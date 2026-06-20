#ifndef BOMBMAN_NET_H
#define BOMBMAN_NET_H

#include <stddef.h>
#include <stdint.h>

#include "ws.h"

#define NET_MAX_CLIENTS 16
#define NET_RXBUF_CAP   2048

typedef struct {
    int     fd;
    int     in_use;
    int     handshaken;
    uint8_t pid;            /* set after HELLO/WELCOME */
    uint8_t got_hello;
    uint8_t rxbuf[NET_RXBUF_CAP];
    size_t  rxlen;
} Client;

typedef struct {
    int     listen_fd;
    int     epoll_fd;
    int     timer_fd;
    Client  clients[NET_MAX_CLIENTS];
} Server;

void net_server_init(Server *s);
int  net_listen(Server *s, int port);
int  net_accept(Server *s);
void net_close_client(Server *s, int idx);
int  net_find_by_fd(Server *s, int fd);

/* Send to a single client. Returns 0/-1. */
int  net_send(Client *c, const uint8_t *buf, size_t len);
/* Broadcast to every handshaken client. */
void net_broadcast(Server *s, const uint8_t *buf, size_t len);

#endif
