/*
 * TCP listen + per-client buffer bookkeeping. Single-threaded, epoll-driven
 * (epoll setup itself lives in main.c).
 */
#define _GNU_SOURCE
#include "net.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

void net_server_init(Server *s) {
    memset(s, 0, sizeof(*s));
    s->listen_fd = -1;
    s->epoll_fd  = -1;
    s->timer_fd  = -1;
    for (int i = 0; i < NET_MAX_CLIENTS; i++) s->clients[i].fd = -1;
}

static int set_nonblock(int fd) {
    int fl = fcntl(fd, F_GETFL, 0);
    if (fl < 0) return -1;
    return fcntl(fd, F_SETFL, fl | O_NONBLOCK);
}

int net_listen(Server *s, int port) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons((uint16_t)port);
    if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) { close(fd); return -1; }
    if (listen(fd, 16) < 0) { close(fd); return -1; }
    if (set_nonblock(fd) < 0) { close(fd); return -1; }
    s->listen_fd = fd;
    return 0;
}

int net_accept(Server *s) {
    int fd = accept(s->listen_fd, NULL, NULL);
    if (fd < 0) return -1;
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    set_nonblock(fd);

    int slot = -1;
    for (int i = 0; i < NET_MAX_CLIENTS; i++) {
        if (!s->clients[i].in_use) { slot = i; break; }
    }
    if (slot < 0) {
        close(fd);
        return -1;
    }
    Client *c = &s->clients[slot];
    memset(c, 0, sizeof(*c));
    c->fd = fd;
    c->in_use = 1;
    c->pid = 0xFF;
    return slot;
}

void net_close_client(Server *s, int idx) {
    if (idx < 0 || idx >= NET_MAX_CLIENTS) return;
    Client *c = &s->clients[idx];
    if (!c->in_use) return;
    if (c->fd >= 0) close(c->fd);
    memset(c, 0, sizeof(*c));
    c->fd = -1;
}

int net_find_by_fd(Server *s, int fd) {
    for (int i = 0; i < NET_MAX_CLIENTS; i++) {
        if (s->clients[i].in_use && s->clients[i].fd == fd) return i;
    }
    return -1;
}

int net_send(Client *c, const uint8_t *buf, size_t len) {
    if (!c || !c->in_use || !c->handshaken) return -1;
    return ws_write_frame(c->fd, buf, len);
}

void net_broadcast(Server *s, const uint8_t *buf, size_t len) {
    for (int i = 0; i < NET_MAX_CLIENTS; i++) {
        Client *c = &s->clients[i];
        if (!c->in_use || !c->handshaken) continue;
        if (ws_write_frame(c->fd, buf, len) < 0) {
            /* peer probably dropped; close and let epoll clean up later. */
            net_close_client(s, i);
        }
    }
}
