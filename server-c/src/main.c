/*
 * bombman-server entry point.
 *
 * Single-threaded epoll loop: listen socket + per-client TCP sockets +
 * a 30 Hz timerfd. When the timer fires we step the game and broadcast
 * STATE/EVENT. Strictly POSIX/Linux.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <sys/timerfd.h>
#include <time.h>
#include <unistd.h>

#include "bot.h"
#include "game.h"
#include "net.h"
#include "proto.h"
#include "ws.h"

/* Wall-clock instant the server started accepting connections — used to
 * trigger lobby auto-fill after 10 seconds when `-b auto` is set. */
static time_t g_lobby_started_at = 0;
/* CLI knobs: how many bots to add proactively, and whether to fill up to
 * 4 humans+bots after a 10 s lobby. -1 = unset. */
static int g_bots_requested = 0;
static int g_bots_auto = 0;
static int g_bot_diff = 1;

/* Fill empty player slots with bots, capped so we don't exceed `target`
 * total players. Returns the number of bots added this call. */
static int spawn_bots(Game *g, int target) {
    int added = 0;
    while (g->nPlayers < target && g->nPlayers < MAX_PLAYERS) {
        char nm[8] = "BOT";
        int pid = game_join(g, nm, (uint8_t)g->nPlayers);
        if (pid < 0) break;
        bot_init(g, (uint8_t)pid, (uint8_t)g_bot_diff);
        /* Bots come pre-ready so they never gate the lobby on a human. */
        g->players[pid].ready = 1;
        added++;
    }
    return added;
}

/* Append one bot at the next free pid (joining as a new player or, if the
 * tail is "gone", recycling that slot). Returns the new pid or -1. */
static int add_one_bot(Game *g, uint8_t diff) {
    if (diff > 2) diff = 2;
    /* Recycle a gone slot if there is one. */
    for (int i = 0; i < g->nPlayers; i++) {
        if (g->players[i].gone) {
            Player *p = &g->players[i];
            uint8_t color = p->color;
            uint8_t id = p->id;
            memset(p, 0, sizeof(*p));
            p->id = id;
            p->color = color;
            p->flags = PF_ALIVE;
            p->hp = 1;
            p->bombs_max = 1;
            p->power = 2;
            p->speed = 2;
            strncpy(p->name, "BOT", sizeof(p->name) - 1);
            bot_init(g, (uint8_t)i, diff);
            p->ready = 1;
            return i;
        }
    }
    if (g->nPlayers >= MAX_PLAYERS) return -1;
    char nm[8] = "BOT";
    int pid = game_join(g, nm, (uint8_t)g->nPlayers);
    if (pid < 0) return -1;
    bot_init(g, (uint8_t)pid, diff);
    g->players[pid].ready = 1;
    return pid;
}

static void broadcast_lobby_roster(Server *s, const Game *g) {
    if (g->phase != PHASE_LOBBY) return;
    uint8_t buf[256];
    size_t n = proto_event_lobby_roster(g, buf, sizeof(buf));
    if (n) net_broadcast(s, buf, n);
}

/* Count connected (handshaken + HELLO'd, non-gone, non-bot) human players. */
static int count_connected_humans(const Server *s, const Game *g) {
    int n = 0;
    for (int i = 0; i < NET_MAX_CLIENTS; i++) {
        const Client *c = &s->clients[i];
        if (!c->in_use || !c->got_hello) continue;
        if (c->pid >= g->nPlayers) continue;
        const Player *p = &g->players[c->pid];
        if (p->gone || p->is_bot) continue;
        n++;
    }
    return n;
}

/* If a match is running with zero connected humans, terminate it: reset the
 * engine to a fresh LOBBY so any spectator (host display) and the next human
 * to connect get a clean room rather than bots-vs-bots that nobody is
 * watching or controlling. Re-seeds the map so the next round isn't a copy. */
static void maybe_terminate_unattended_match(Server *s, Game *g) {
    if (g->phase == PHASE_LOBBY) return;
    if (count_connected_humans(s, g) > 0) return;
    uint32_t new_seed = g->seed ^ ((uint32_t)g->tick + 0x9e3779b9u);
    if (new_seed == 0) new_seed = 1;
    uint8_t mode = g->mode;
    game_init(g, mode, new_seed);
    /* game_init wiped the event queue; notify spectators explicitly so the
     * host display can swap from match HUD back to "WAITING FOR PLAYERS". */
    uint8_t buf[8];
    size_t n = proto_event_phase_change(PHASE_LOBBY, 0, buf);
    if (n) net_broadcast(s, buf, n);
    fprintf(stderr, "[match] no humans left — terminated, reset to LOBBY\n");
}

/* Disconnect wrapper: in LOBBY, mark the human's slot gone so the roster
 * stops showing them. Outside LOBBY we keep the existing zombie behaviour
 * (the engine treats the player as still present but with zeroed input) UNTIL
 * the last human leaves — then we terminate the match. */
static void client_disconnect(Server *s, Game *g, int idx) {
    if (idx < 0 || idx >= NET_MAX_CLIENTS) return;
    Client *c = &s->clients[idx];
    int was_engine_member = c->in_use && c->got_hello;
    uint8_t pid = c->pid;
    int phase_was_lobby = (g->phase == PHASE_LOBBY);
    net_close_client(s, idx);
    if (was_engine_member && phase_was_lobby && pid < g->nPlayers
        && !g->players[pid].is_bot && !g->players[pid].gone) {
        /* Make sure no other client still claims this pid before evicting. */
        int still_owned = 0;
        for (int j = 0; j < NET_MAX_CLIENTS; j++) {
            if (s->clients[j].in_use && s->clients[j].got_hello
                && s->clients[j].pid == pid) { still_owned = 1; break; }
        }
        if (!still_owned) {
            game_remove_slot(g, pid);
            broadcast_lobby_roster(s, g);
        }
    }
    /* Outside LOBBY (countdown/playing/round-end/match-end), check if any
     * humans are still attached. If not, terminate the unattended match. */
    if (!phase_was_lobby) {
        maybe_terminate_unattended_match(s, g);
    }
}

static volatile sig_atomic_t g_stop = 0;
static void on_signal(int sig) { (void)sig; g_stop = 1; }

static int looks_like_http_complete(const uint8_t *buf, size_t len) {
    /* Headers done when we've seen CRLFCRLF. */
    if (len < 4) return 0;
    for (size_t i = 0; i + 3 < len; i++) {
        if (buf[i] == '\r' && buf[i+1] == '\n' && buf[i+2] == '\r' && buf[i+3] == '\n') {
            return 1;
        }
    }
    return 0;
}

static void emit_events(Server *s, Game *g) {
    uint8_t buf[16];
    for (int i = 0; i < g->nEvents; i++) {
        size_t n = proto_encode_event(&g->events[i], buf);
        if (n) net_broadcast(s, buf, n);
    }
    g->nEvents = 0;
}

static void handle_client_message(Server *s, Game *g, int idx,
                                  const uint8_t *msg, size_t mlen) {
    Client *c = &s->clients[idx];
    if (mlen == 0) return;
    uint8_t reply[16];

    switch (msg[0]) {
        case OP_HELLO: {
            if (c->got_hello) return;
            char name[16];
            uint8_t color, mode, flags;
            if (proto_parse_hello(msg, mlen, name, &color, &mode, &flags) < 0) return;
            /* Reconnect: if a player with the same name+color is already in
             * a slot AND no other client currently owns that pid, rebind to
             * it instead of allocating a new slot. Prevents phantom players
             * when a single browser session reconnects (e.g. vite HMR). */
            int pid = -1;
            for (int i = 0; i < g->nPlayers; i++) {
                if (g->players[i].color != color) continue;
                if (strncmp(g->players[i].name, name, sizeof(g->players[i].name)) != 0) continue;
                /* Check no other client already owns this pid. */
                int taken = 0;
                for (int j = 0; j < NET_MAX_CLIENTS; j++) {
                    if (j == idx) continue;
                    if (s->clients[j].in_use && s->clients[j].got_hello
                        && s->clients[j].pid == i) { taken = 1; break; }
                }
                if (!taken) {
                    pid = i;
                    /* Reconnect "un-gone" — clear the eviction flag so the
                     * player reappears in the roster + STATE. */
                    if (g->players[i].gone) {
                        g->players[i].gone = 0;
                        g->players[i].flags = PF_ALIVE;
                        g->players[i].hp = 1;
                    }
                    break;
                }
            }
            if (pid < 0) {
                pid = game_join(g, name, color);
                if (pid < 0) {
                    /* Server full — close. */
                    net_close_client(s, idx);
                    return;
                }
                fprintf(stderr, "[H] new pid=%d name=%s nP=%d\n", pid, name, g->nPlayers);
            } else {
                fprintf(stderr, "[H] rebind pid=%d name=%s nP=%d\n", pid, name, g->nPlayers);
            }
            c->pid = (uint8_t)pid;
            c->got_hello = 1;
            size_t n = proto_welcome((uint8_t)pid, TICK_HZ, MAP_W, MAP_H,
                                     (uint16_t)g->seed, reply);
            net_send(c, reply, n);
            /* "Practice vs AI" — top up the room with bots so the lone human
             * can ready up and the match starts immediately. Bots get
             * ready=1 in spawn_bots, so the lobby gate clears as soon as
             * the human readies. Cap at 4 total participants for solo. */
            if (flags & HELLO_FLAG_PRACTICE_VS_AI) {
                int want = 4 - g->nPlayers;
                if (want > 0) spawn_bots(g, g->nPlayers + want);
            }
            broadcast_lobby_roster(s, g);
            break;
        }
        case OP_INPUT: {
            uint8_t bits;
            if (proto_parse_input(msg, mlen, &bits) < 0) return;
            if (c->got_hello) {
                uint8_t was_ready = g->players[c->pid].ready;
                game_set_input(g, c->pid, bits);
                /* Re-broadcast roster on every ready-bit edge in LOBBY. */
                if (g->phase == PHASE_LOBBY && was_ready != g->players[c->pid].ready) {
                    broadcast_lobby_roster(s, g);
                }
            }
            break;
        }
        case OP_LOBBY_CMD: {
            uint8_t cmd, arg;
            if (proto_parse_lobby_cmd(msg, mlen, &cmd, &arg) < 0) return;
            if (g->phase != PHASE_LOBBY) return; /* silently ignored */
            int changed = 0;
            switch (cmd) {
                case LOBBY_CMD_ADD_BOT: {
                    if (add_one_bot(g, arg) >= 0) changed = 1;
                    break;
                }
                case LOBBY_CMD_REMOVE_ALL_BOTS: {
                    for (int i = 0; i < g->nPlayers; i++) {
                        if (!g->players[i].gone && g->players[i].is_bot) {
                            game_remove_slot(g, (uint8_t)i);
                            changed = 1;
                        }
                    }
                    break;
                }
                case LOBBY_CMD_REMOVE_BOT: {
                    if (arg < g->nPlayers && !g->players[arg].gone
                        && g->players[arg].is_bot) {
                        game_remove_slot(g, arg);
                        changed = 1;
                    }
                    break;
                }
                case LOBBY_CMD_SET_WINS_TARGET: {
                    if (arg < 1) arg = 1;
                    if (arg > 9) arg = 9;
                    if (g->wins_target_override != arg) {
                        g->wins_target_override = arg;
                        changed = 1;
                    }
                    break;
                }
                default: break;
            }
            if (changed) broadcast_lobby_roster(s, g);
            break;
        }
        case OP_PING: {
            uint8_t nonce;
            if (proto_parse_ping(msg, mlen, &nonce) < 0) return;
            size_t n = proto_pong(nonce, reply);
            net_send(c, reply, n);
            break;
        }
        case OP_CHAT: {
            uint8_t from, emote;
            if (proto_parse_chat(msg, mlen, &from, &emote) < 0) return;
            /* Trust server-side id, not whatever the client claimed. */
            size_t n = proto_chat(c->pid, emote, reply);
            net_broadcast(s, reply, n);
            break;
        }
        default:
            /* Unknown opcode — ignore (forward-compat). */
            break;
    }
}

static void on_client_readable(Server *s, Game *g, int idx) {
    Client *c = &s->clients[idx];
    while (1) {
        ssize_t n = recv(c->fd, c->rxbuf + c->rxlen,
                         NET_RXBUF_CAP - c->rxlen, 0);
        if (n == 0) { client_disconnect(s, g, idx); return; }
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) break;
            if (errno == EINTR) continue;
            client_disconnect(s, g, idx);
            return;
        }
        c->rxlen += (size_t)n;
        if (c->rxlen == NET_RXBUF_CAP && !c->handshaken
            && !looks_like_http_complete(c->rxbuf, c->rxlen)) {
            /* Buffer full without a complete HTTP request → bail. */
            client_disconnect(s, g, idx);
            return;
        }
    }

    if (!c->handshaken) {
        if (!looks_like_http_complete(c->rxbuf, c->rxlen)) return;
        /* Null-terminate for the parser. */
        if (c->rxlen >= NET_RXBUF_CAP) c->rxlen = NET_RXBUF_CAP - 1;
        c->rxbuf[c->rxlen] = 0;
        if (ws_handshake(c->fd, (const char *)c->rxbuf) < 0) {
            client_disconnect(s, g, idx);
            return;
        }
        c->handshaken = 1;
        c->rxlen = 0;
        /* Force the next broadcast STATE to be a full-map keyframe so this
         * newly-attached client paints tiles immediately. Without this, a
         * scene that mounts between keyframes (every 30 ticks = 1 s) shows
         * empty floor until the next keyframe — and async atlas loading can
         * push the scene mount past that window entirely, leaving the player
         * staring at blank tiles for several seconds. */
        g->dirty_lo = 0;
        g->dirty_hi = MAP_W * MAP_H;
        /* Push the current phase to the new client. Without this, a tab that
         * opens after a match has started has no way to know — the server only
         * emits PHASE_CHANGE on transitions. The lobby UI uses this to grey
         * out bot controls (LOBBY_CMD is silently ignored outside LOBBY). */
        {
            uint8_t buf[8];
            size_t n = proto_event_phase_change(g->phase, 0, buf);
            if (n) net_send(c, buf, n);
        }
        /* Send an initial LOBBY_ROSTER snapshot so the lobby UI populates
         * immediately on connect, before the user does anything. Only valid
         * in LOBBY (proto_event_lobby_roster reflects pre-match roster). */
        if (g->phase == PHASE_LOBBY) {
            uint8_t buf[256];
            size_t n = proto_event_lobby_roster(g, buf, sizeof(buf));
            if (n) net_send(c, buf, n);
        }
        return;
    }

    /* Drain as many app frames as are buffered. */
    while (1) {
        uint8_t msg[WS_FRAME_MAX];
        size_t  mlen = 0;
        int r = ws_consume_frame(c->fd, c->rxbuf, &c->rxlen,
                                 msg, sizeof(msg), &mlen);
        if (r == 0)  break;          /* need more bytes */
        if (r == -1) { client_disconnect(s, g, idx); return; }
        if (r == -2) { client_disconnect(s, g, idx); return; }
        if (r == 1)  handle_client_message(s, g, idx, msg, mlen);
        /* r == 2 (ping/pong already handled inside ws_consume_frame) */
    }
}

int main(int argc, char **argv) {
    int port = 8080;
    int mode = 0;
    uint32_t cli_seed = 0;  /* 0 = use time(NULL); >0 = use this seed verbatim */
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "-p") && i + 1 < argc) { port = atoi(argv[++i]); }
        else if (!strcmp(argv[i], "-m") && i + 1 < argc) { mode = atoi(argv[++i]); }
        else if (!strcmp(argv[i], "-s") && i + 1 < argc) {
            cli_seed = (uint32_t)strtoul(argv[++i], NULL, 0);
        }
        else if (!strcmp(argv[i], "-b") && i + 1 < argc) {
            const char *v = argv[++i];
            if (!strcmp(v, "auto")) { g_bots_auto = 1; }
            else { g_bots_requested = atoi(v); }
        }
        else if (!strcmp(argv[i], "-d") && i + 1 < argc) {
            g_bot_diff = atoi(argv[++i]);
            if (g_bot_diff < 0) g_bot_diff = 0;
            if (g_bot_diff > 4) g_bot_diff = 4;  /* 4 = random per round */
        }
        else if (!strcmp(argv[i], "-h") || !strcmp(argv[i], "--help")) {
            fprintf(stderr, "usage: %s [-p PORT] [-m MODE 0..3] [-s SEED] [-b N|auto] [-d 0..4]\n", argv[0]);
            return 0;
        }
    }
    if (mode < 0 || mode > 3) { fprintf(stderr, "bad mode\n"); return 2; }
    if (g_bots_requested < 0) g_bots_requested = 0;
    if (g_bots_requested > 7) g_bots_requested = 7;

    signal(SIGINT,  on_signal);
    signal(SIGTERM, on_signal);
    signal(SIGPIPE, SIG_IGN);

    Server s;
    Game   g;
    net_server_init(&s);

    uint32_t seed = cli_seed ? cli_seed : (uint32_t)time(NULL);
    game_init(&g, (uint8_t)mode, seed);
    g_lobby_started_at = time(NULL);

    /* If the operator asked for explicit bots up front, seed them now so
     * the game starts playing immediately (game_join flips LOBBY→PLAYING
     * after the first join). */
    if (g_bots_requested > 0) {
        spawn_bots(&g, g_bots_requested);
    }

    if (net_listen(&s, port) < 0) {
        perror("listen");
        return 1;
    }

    s.epoll_fd = epoll_create1(EPOLL_CLOEXEC);
    if (s.epoll_fd < 0) { perror("epoll_create1"); return 1; }

    struct epoll_event ev;
    ev.events = EPOLLIN;
    ev.data.fd = s.listen_fd;
    epoll_ctl(s.epoll_fd, EPOLL_CTL_ADD, s.listen_fd, &ev);

    s.timer_fd = timerfd_create(CLOCK_MONOTONIC, TFD_CLOEXEC | TFD_NONBLOCK);
    if (s.timer_fd < 0) { perror("timerfd_create"); return 1; }
    struct itimerspec its;
    /* 30 Hz: 33_333_333 ns. */
    its.it_value.tv_sec = 0;
    its.it_value.tv_nsec = 33333333;
    its.it_interval.tv_sec = 0;
    its.it_interval.tv_nsec = 33333333;
    timerfd_settime(s.timer_fd, 0, &its, NULL);
    ev.events = EPOLLIN;
    ev.data.fd = s.timer_fd;
    epoll_ctl(s.epoll_fd, EPOLL_CTL_ADD, s.timer_fd, &ev);

    printf("bombman-server listening on :%d mode=%d\n", port, mode);
    fflush(stdout);

    uint8_t state_buf[PROTO_STATE_MAX];

    while (!g_stop) {
        struct epoll_event events[NET_MAX_CLIENTS + 4];
        int n = epoll_wait(s.epoll_fd, events, NET_MAX_CLIENTS + 4, -1);
        if (n < 0) {
            if (errno == EINTR) continue;
            perror("epoll_wait");
            break;
        }
        for (int i = 0; i < n; i++) {
            int fd = events[i].data.fd;
            if (fd == s.listen_fd) {
                int idx = net_accept(&s);
                if (idx >= 0) {
                    struct epoll_event cev;
                    cev.events = EPOLLIN | EPOLLRDHUP;
                    cev.data.fd = s.clients[idx].fd;
                    epoll_ctl(s.epoll_fd, EPOLL_CTL_ADD, cev.data.fd, &cev);
                }
            } else if (fd == s.timer_fd) {
                uint64_t expirations;
                ssize_t r = read(s.timer_fd, &expirations, sizeof(expirations));
                (void)r;
                /* The 10s lobby auto-fill used to top up to 4 players with
                 * bots if `-b auto` was set. We removed it because it defeats
                 * the explicit READY gate added in the ready-up UX change.
                 * `-b N` still seeds N bots up front (those come pre-ready). */
                (void)g_lobby_started_at; (void)g_bots_auto;
                /* Bot decisions land BEFORE the tick so their input applies
                 * the same frame. */
                for (uint8_t pid = 0; pid < g.nPlayers; pid++) {
                    if (bot_is_bot(&g, pid)) bot_tick(&g, pid);
                }
                uint8_t prev_phase = g.phase;
                game_tick(&g);
                emit_events(&s, &g);
                size_t slen = proto_state(&g, state_buf);
                net_broadcast(&s, state_buf, slen);
                /* On entry into LOBBY (post-MATCH_END), the engine cleared
                 * each human's ready flag but the event queue only carries the
                 * PHASE_CHANGE. Without a fresh LOBBY_ROSTER the client's
                 * re-mounted ready overlay reads its stale cached roster
                 * (humans appearing ready=true from the pre-match snapshot)
                 * and shows "Waiting for 0 players to ready up" while the
                 * server is still waiting on the human. Push the truth. */
                if (prev_phase != PHASE_LOBBY && g.phase == PHASE_LOBBY) {
                    broadcast_lobby_roster(&s, &g);
                }
            } else {
                int idx = net_find_by_fd(&s, fd);
                if (idx < 0) {
                    epoll_ctl(s.epoll_fd, EPOLL_CTL_DEL, fd, NULL);
                    close(fd);
                    continue;
                }
                if (events[i].events & (EPOLLERR | EPOLLHUP | EPOLLRDHUP)) {
                    epoll_ctl(s.epoll_fd, EPOLL_CTL_DEL, fd, NULL);
                    client_disconnect(&s, &g, idx);
                    continue;
                }
                on_client_readable(&s, &g, idx);
                if (!s.clients[idx].in_use) {
                    epoll_ctl(s.epoll_fd, EPOLL_CTL_DEL, fd, NULL);
                }
            }
        }
    }

    printf("bombman-server shutting down\n");
    for (int i = 0; i < NET_MAX_CLIENTS; i++) {
        if (s.clients[i].in_use) net_close_client(&s, i);
    }
    if (s.listen_fd >= 0) close(s.listen_fd);
    if (s.timer_fd  >= 0) close(s.timer_fd);
    if (s.epoll_fd  >= 0) close(s.epoll_fd);
    return 0;
}
