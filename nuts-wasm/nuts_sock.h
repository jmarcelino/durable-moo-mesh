#ifndef NUTS_SOCK_H
#define NUTS_SOCK_H

#include <stddef.h>
#include <stdint.h>

#define NUTS_MAX_CLIENTS     64
#define NUTS_RX_RING_SIZE    4096
#define NUTS_TX_RING_SIZE    32768
#define NUTS_RADIO_MTU_BYTES 160

/* Colour modes for non-radio clients */
#define NUTS_COLOUR_OFF   0
#define NUTS_COLOUR_TILDE 1
#define NUTS_COLOUR_ANSI  2

typedef struct {
    int in_use;
    int client_id;
    int closed;
    int is_mesh_radio;
    char remote_label[64];

    uint8_t rx_buf[NUTS_RX_RING_SIZE];
    size_t rx_head;
    size_t rx_tail;
    size_t rx_count;

    uint8_t tx_buf[NUTS_TX_RING_SIZE];
    size_t tx_head;
    size_t tx_tail;
    size_t tx_count;
} nuts_sock_t;

void nuts_sock_reset_all(void);
int nuts_sock_open(int client_id, const char *remote_label, int is_mesh_radio);
int nuts_sock_find(int client_id);
nuts_sock_t *nuts_sock_get(int slot);
void nuts_sock_mark_closed(int slot);
void nuts_sock_release(int slot);

int nuts_sock_rx_push(int slot, const uint8_t *data, size_t len);
int nuts_sock_rx_pop_line(int slot, char *out_line, size_t max_len);

void nuts_sock_tx_push_raw(int slot, const uint8_t *data, size_t len);
void nuts_sock_tx_write(int slot, const char *text, int colour_mode);
int nuts_sock_tx_pop(int slot, uint8_t *out_buf, size_t max_len);

/* Utility: strip NUTS tilde codes (~OL, ~FR, etc.) and ANSI escapes */
size_t nuts_strip_codes(const char *src, char *dst, size_t dst_cap);

#endif /* NUTS_SOCK_H */
