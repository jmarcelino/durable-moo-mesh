#include "nuts_sock.h"

#include <string.h>

static nuts_sock_t g_socks[NUTS_MAX_CLIENTS];

typedef struct {
    const char *code;
    const char *ansi;
} nuts_colour_map_t;

static const nuts_colour_map_t g_colour_map[] = {
    { "RS", "\x1b[0m" },
    { "OL", "\x1b[1m" },
    { "UL", "\x1b[4m" },
    { "LI", "\x1b[5m" },
    { "RV", "\x1b[7m" },
    { "FK", "\x1b[30m" },
    { "FR", "\x1b[31m" },
    { "FG", "\x1b[32m" },
    { "FY", "\x1b[33m" },
    { "FB", "\x1b[34m" },
    { "FM", "\x1b[35m" },
    { "FT", "\x1b[36m" },
    { "FW", "\x1b[37m" },
    { "BK", "\x1b[40m" },
    { "BR", "\x1b[41m" },
    { "BG", "\x1b[42m" },
    { "BY", "\x1b[43m" },
    { "BB", "\x1b[44m" },
    { "BM", "\x1b[45m" },
    { "BT", "\x1b[46m" },
    { "BW", "\x1b[47m" },
    { NULL, NULL }
};

static const char *lookup_tilde_ansi(const char *p) {
    for (int i = 0; g_colour_map[i].code != NULL; i++) {
        if (p[0] == g_colour_map[i].code[0] && p[1] == g_colour_map[i].code[1]) {
            return g_colour_map[i].ansi;
        }
    }
    return NULL;
}

void nuts_sock_reset_all(void) {
    memset(g_socks, 0, sizeof(g_socks));
}

int nuts_sock_find(int client_id) {
    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        if (g_socks[i].in_use && g_socks[i].client_id == client_id) {
            return i;
        }
    }
    return -1;
}

nuts_sock_t *nuts_sock_get(int slot) {
    if (slot < 0 || slot >= NUTS_MAX_CLIENTS || !g_socks[slot].in_use) {
        return NULL;
    }
    return &g_socks[slot];
}

int nuts_sock_open(int client_id, const char *remote_label, int is_mesh_radio) {
    if (nuts_sock_find(client_id) >= 0) return -1;
    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        if (!g_socks[i].in_use) {
            memset(&g_socks[i], 0, sizeof(g_socks[i]));
            g_socks[i].in_use = 1;
            g_socks[i].client_id = client_id;
            g_socks[i].is_mesh_radio = is_mesh_radio ? 1 : 0;
            if (remote_label && remote_label[0] != '\0') {
                strncpy(g_socks[i].remote_label, remote_label, sizeof(g_socks[i].remote_label) - 1);
            } else {
                strncpy(g_socks[i].remote_label, is_mesh_radio ? "lora-mesh" : "web-crt", sizeof(g_socks[i].remote_label) - 1);
            }
            return i;
        }
    }
    return -1;
}

void nuts_sock_mark_closed(int slot) {
    nuts_sock_t *s = nuts_sock_get(slot);
    if (s) s->closed = 1;
}

void nuts_sock_release(int slot) {
    if (slot >= 0 && slot < NUTS_MAX_CLIENTS) {
        memset(&g_socks[slot], 0, sizeof(g_socks[slot]));
    }
}

int nuts_sock_rx_push(int slot, const uint8_t *data, size_t len) {
    nuts_sock_t *s = nuts_sock_get(slot);
    if (!s || !data) return -1;
    size_t pushed = 0;
    for (size_t i = 0; i < len; i++) {
        if (s->rx_count >= NUTS_RX_RING_SIZE) break;
        /* Ignore Telnet IAC sequences or NUL bytes cleanly */
        uint8_t ch = data[i];
        if (ch == 0) continue;
        s->rx_buf[s->rx_tail] = ch;
        s->rx_tail = (s->rx_tail + 1) % NUTS_RX_RING_SIZE;
        s->rx_count++;
        pushed++;
    }
    return (int)pushed;
}

int nuts_sock_rx_pop_line(int slot, char *out_line, size_t max_len) {
    nuts_sock_t *s = nuts_sock_get(slot);
    if (!s || !out_line || max_len == 0) return 0;

    /* Scan for '\n' or '\r' */
    size_t found_idx = (size_t)-1;
    for (size_t i = 0; i < s->rx_count; i++) {
        uint8_t ch = s->rx_buf[(s->rx_head + i) % NUTS_RX_RING_SIZE];
        if (ch == '\n' || ch == '\r') {
            found_idx = i;
            break;
        }
    }
    if (found_idx == (size_t)-1) return 0;

    size_t out_pos = 0;
    for (size_t i = 0; i < found_idx; i++) {
        uint8_t ch = s->rx_buf[s->rx_head];
        s->rx_head = (s->rx_head + 1) % NUTS_RX_RING_SIZE;
        s->rx_count--;
        if (ch == 0x08 || ch == 0x7f) {
            if (out_pos > 0) out_pos--;
        } else if (ch >= 0x20 && ch != 0xff && out_pos + 1 < max_len) {
            out_line[out_pos++] = (char)ch;
        }
    }
    out_line[out_pos] = '\0';

    /* Consume line terminator (\r\n or \n or \r) */
    uint8_t term = s->rx_buf[s->rx_head];
    s->rx_head = (s->rx_head + 1) % NUTS_RX_RING_SIZE;
    s->rx_count--;
    if (term == '\r' && s->rx_count > 0) {
        uint8_t next = s->rx_buf[s->rx_head];
        if (next == '\n') {
            s->rx_head = (s->rx_head + 1) % NUTS_RX_RING_SIZE;
            s->rx_count--;
        }
    }
    return 1;
}

void nuts_sock_tx_push_raw(int slot, const uint8_t *data, size_t len) {
    nuts_sock_t *s = nuts_sock_get(slot);
    if (!s || !data || len == 0) return;
    for (size_t i = 0; i < len; i++) {
        if (s->tx_count >= NUTS_TX_RING_SIZE) {
            /* Drop oldest byte on overflow to keep ring buffer bounded */
            s->tx_head = (s->tx_head + 1) % NUTS_TX_RING_SIZE;
            s->tx_count--;
        }
        s->tx_buf[s->tx_tail] = data[i];
        s->tx_tail = (s->tx_tail + 1) % NUTS_TX_RING_SIZE;
        s->tx_count++;
    }
}

size_t nuts_strip_codes(const char *src, char *dst, size_t dst_cap) {
    if (!src || !dst || dst_cap == 0) return 0;
    size_t out = 0;
    for (size_t i = 0; src[i] != '\0' && out + 1 < dst_cap; ) {
        if (src[i] == '~' && src[i + 1] != '\0' && src[i + 2] != '\0' &&
            lookup_tilde_ansi(&src[i + 1]) != NULL) {
            i += 3;
            continue;
        }
        if (src[i] == '\x1b' && src[i + 1] == '[') {
            i += 2;
            while (src[i] != '\0' && !((src[i] >= 'A' && src[i] <= 'Z') || (src[i] >= 'a' && src[i] <= 'z'))) {
                i++;
            }
            if (src[i] != '\0') i++;
            continue;
        }
        dst[out++] = src[i++];
    }
    dst[out] = '\0';
    return out;
}

static void push_radio_lines(int slot, const char *plain) {
    /* Enforce <= 160 bytes per line (max 159 payload bytes + '\n') so every
     * talker line fits inside a single MeshCore LoRa packet. */
    const size_t max_payload = NUTS_RADIO_MTU_BYTES - 1;
    const char *p = plain;
    while (*p != '\0') {
        const char *nl = strchr(p, '\n');
        size_t line_len = nl ? (size_t)(nl - p) : strlen(p);
        while (line_len > 0 && p[line_len - 1] == '\r') {
            line_len--;
        }

        if (line_len == 0) {
            if (nl) {
                p = nl + 1;
                continue;
            }
            break;
        }

        size_t offset = 0;
        while (offset < line_len) {
            size_t rem = line_len - offset;
            size_t chunk = rem > max_payload ? max_payload : rem;
            if (rem > max_payload) {
                /* Prefer clean word wrap inside the 159-byte LoRa budget */
                size_t wrap = chunk;
                while (wrap > max_payload / 2 && p[offset + wrap] != ' ') {
                    wrap--;
                }
                if (p[offset + wrap] == ' ') {
                    chunk = wrap;
                }
            }
            nuts_sock_tx_push_raw(slot, (const uint8_t *)(p + offset), chunk);
            uint8_t lf = '\n';
            nuts_sock_tx_push_raw(slot, &lf, 1);
            offset += chunk;
            while (offset < line_len && p[offset] == ' ') {
                offset++;
            }
        }

        if (!nl) break;
        p = nl + 1;
    }
}

void nuts_sock_tx_write(int slot, const char *text, int colour_mode) {
    nuts_sock_t *s = nuts_sock_get(slot);
    if (!s || !text || text[0] == '\0') return;

    if (s->is_mesh_radio) {
        char stripped[4096];
        nuts_strip_codes(text, stripped, sizeof(stripped));
        push_radio_lines(slot, stripped);
        return;
    }

    char out[4096];
    size_t pos = 0;
    for (size_t i = 0; text[i] != '\0' && pos + 16 < sizeof(out); ) {
        if (text[i] == '~' && text[i + 1] != '\0' && text[i + 2] != '\0') {
            const char *ansi = lookup_tilde_ansi(&text[i + 1]);
            if (ansi != NULL) {
                if (colour_mode == NUTS_COLOUR_ANSI) {
                    size_t alen = strlen(ansi);
                    if (pos + alen < sizeof(out) - 1) {
                        memcpy(out + pos, ansi, alen);
                        pos += alen;
                    }
                } else if (colour_mode == NUTS_COLOUR_TILDE) {
                    out[pos++] = text[i];
                    out[pos++] = text[i + 1];
                    out[pos++] = text[i + 2];
                }
                /* NUTS_COLOUR_OFF strips tilde codes */
                i += 3;
                continue;
            }
        }
        if (text[i] == '\n') {
            if (i == 0 || text[i - 1] != '\r') {
                out[pos++] = '\r';
            }
            out[pos++] = '\n';
            i++;
            continue;
        }
        out[pos++] = text[i++];
    }
    nuts_sock_tx_push_raw(slot, (const uint8_t *)out, pos);
}

int nuts_sock_tx_pop(int slot, uint8_t *out_buf, size_t max_len) {
    nuts_sock_t *s = nuts_sock_get(slot);
    if (!s || !out_buf || max_len == 0) return 0;
    size_t n = s->tx_count < max_len ? s->tx_count : max_len;
    for (size_t i = 0; i < n; i++) {
        out_buf[i] = s->tx_buf[s->tx_head];
        s->tx_head = (s->tx_head + 1) % NUTS_TX_RING_SIZE;
        s->tx_count--;
    }
    return (int)n;
}
