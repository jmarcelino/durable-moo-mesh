/*
 * durable-nuts — Clean-room NUTS 3.3.3 (Neil's Unix Talk Server) core
 * adapted for deterministic WebAssembly execution in Cloudflare Durable Objects.
 *
 * Features:
 *   - Classic NUTS 3.3.3 dot-commands, levels, boards, .smail, tilde colours
 *   - Virtualized sockets (nuts_sock.c) & dirty-tracked flat VFS (nuts_vfs.c)
 *   - Default 1990s Portuguese RCCN academic network world map
 *   - ATECC608A hardware-authenticated auto-login hook (nuts_core_auth_ecc)
 *   - MeshCore LoRa 160-byte radio output mode & store-and-forward .smail
 */

#include "nuts333.h"
#include "cyberia_banner.h"
#include "nuts_sock.h"
#include "nuts_vfs.h"

#include <ctype.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define LOGIN_TIMEOUT_SECS 300u
#define IDLE_TIMEOUT_SECS  3600u

static nuts_room_t g_rooms[NUTS_MAX_ROOMS];
static int g_room_count = 0;
static nuts_user_t g_users[NUTS_MAX_CLIENTS];
static uint32_t g_now_epoch = 836179200u; /* 1996-07-01 fallback before first tick */
static uint32_t g_boot_epoch = 836179200u;
static int g_initialized = 0;

static const char *const g_level_names[] = {
    "NEW", "USER", "SUPER", "WIZ", "ARCH", "GOD"
};

/* Outbound bridge event ring (NUTS / LoRa -> LambdaMOO via Durable Object RPC) */
#define BRIDGE_QUEUE_CAP 32
#define BRIDGE_EVENT_MAX 512
static char g_bridge_queue[BRIDGE_QUEUE_CAP][BRIDGE_EVENT_MAX];
static int g_bridge_head = 0;
static int g_bridge_count = 0;

static void json_escape(const char *src, char *dst, size_t cap) {
    size_t out = 0;
    if (!src) {
        if (cap > 0) dst[0] = '\0';
        return;
    }
    for (size_t i = 0; src[i] != '\0' && out + 2 < cap; i++) {
        unsigned char c = (unsigned char)src[i];
        if (c == '"' || c == '\\') {
            if (out + 3 >= cap) break;
            dst[out++] = '\\';
            dst[out++] = (char)c;
        } else if (c == '\n' || c == '\r' || c == '\t') {
            dst[out++] = ' ';
        } else if (c >= 0x20) {
            dst[out++] = (char)c;
        }
    }
    dst[out] = '\0';
}

static int is_bridged_room_idx(int room_idx) {
    if (room_idx < 0 || room_idx >= g_room_count) return 0;
    return strcmp(g_rooms[room_idx].name, "ua") == 0 ||
           strcmp(g_rooms[room_idx].name, "radio") == 0;
}

static void emit_bridge_event(const char *kind, const char *room,
                              const nuts_user_t *u, const char *text) {
    if (!kind || !u) return;
    char esc_sender[64];
    char esc_text[256];
    char esc_room[48];
    char esc_fp[96];
    json_escape(u->name, esc_sender, sizeof(esc_sender));
    json_escape(text ? text : "", esc_text, sizeof(esc_text));
    json_escape(room ? room : "", esc_room, sizeof(esc_room));
    json_escape(u->pubkey_fp, esc_fp, sizeof(esc_fp));

    int slot;
    if (g_bridge_count < BRIDGE_QUEUE_CAP) {
        slot = (g_bridge_head + g_bridge_count) % BRIDGE_QUEUE_CAP;
        g_bridge_count++;
    } else {
        slot = g_bridge_head;
        g_bridge_head = (g_bridge_head + 1) % BRIDGE_QUEUE_CAP;
    }

    snprintf(g_bridge_queue[slot], BRIDGE_EVENT_MAX,
             "{\"kind\":\"%s\",\"room\":\"%s\",\"client_id\":%d,\"sender\":\"%s\","
             "\"hw_auth\":%d,\"pubkey_fp\":\"%s\",\"rssi\":%d,\"snr\":%d,\"hops\":%d,\"text\":\"%s\"}",
             kind, esc_room, u->client_id, esc_sender,
             u->hw_auth ? 1 : 0, esc_fp, u->rssi, u->snr, u->hops, esc_text);
}

/* ---------- Utility helpers ---------- */

static void lower_str(const char *src, char *dst, size_t cap) {
    size_t i = 0;
    for (; src[i] != '\0' && i + 1 < cap; i++) {
        dst[i] = (char)tolower((unsigned char)src[i]);
    }
    dst[i] = '\0';
}

static int ci_equals(const char *a, const char *b) {
    while (*a && *b) {
        if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return 0;
        a++;
        b++;
    }
    return *a == '\0' && *b == '\0';
}

static int ci_prefix(const char *prefix, const char *full) {
    if (!prefix || prefix[0] == '\0') return 0;
    while (*prefix && *full) {
        if (tolower((unsigned char)*prefix) != tolower((unsigned char)*full)) return 0;
        prefix++;
        full++;
    }
    return *prefix == '\0';
}

static void trim_ws(char *s) {
    char *start = s;
    while (*start && isspace((unsigned char)*start)) start++;
    if (start != s) memmove(s, start, strlen(start) + 1);
    size_t len = strlen(s);
    while (len > 0 && isspace((unsigned char)s[len - 1])) {
        s[--len] = '\0';
    }
}

static int sanitize_username(const char *raw, char *out, size_t cap) {
    size_t n = 0;
    for (size_t i = 0; raw[i] != '\0' && n + 1 < cap && n < 16; i++) {
        unsigned char c = (unsigned char)raw[i];
        if (isalnum(c) || c == '_' || c == '-') {
            out[n++] = (char)c;
        }
    }
    out[n] = '\0';
    return n >= 2 ? 1 : 0;
}

/* Deterministic FNV-1a 64-bit hex hash for local cleartext password storage */
static void hash_password(const char *pass, char *out_hex, size_t cap) {
    uint64_t h = 14695981039346656037ULL;
    const char *salt = "NUTS333-RCCN:";
    for (const char *p = salt; *p; p++) {
        h ^= (uint64_t)(unsigned char)*p;
        h *= 1099511628211ULL;
    }
    for (const char *p = pass; *p; p++) {
        h ^= (uint64_t)(unsigned char)*p;
        h *= 1099511628211ULL;
    }
    snprintf(out_hex, cap, "%016llx", (unsigned long long)h);
}

static void write_user_raw(nuts_user_t *u, const char *text) {
    if (!u || !u->in_use) return;
    nuts_sock_tx_write(u->sock_slot, text, u->colour_mode);
}

static void write_userf(nuts_user_t *u, const char *fmt, ...) {
    if (!u || !u->in_use) return;
    char buf[2048];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    nuts_sock_tx_write(u->sock_slot, buf, u->colour_mode);
}

static void write_room_except(int room_idx, nuts_user_t *except, const char *fmt, ...) {
    char buf[2048];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);

    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        nuts_user_t *u = &g_users[i];
        if (!u->in_use || u->login_stage != STAGE_LOGGED_IN) continue;
        if (u == except) continue;
        if (room_idx >= 0 && u->room_idx != room_idx) continue;
        if (u->ignall) continue;
        write_user_raw(u, buf);
    }
}

static int find_room(const char *name) {
    for (int i = 0; i < g_room_count; i++) {
        if (ci_equals(g_rooms[i].name, name)) return i;
    }
    for (int i = 0; i < g_room_count; i++) {
        if (ci_prefix(name, g_rooms[i].name)) return i;
    }
    return -1;
}

static nuts_user_t *find_online_user(const char *name) {
    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        if (g_users[i].in_use && g_users[i].login_stage == STAGE_LOGGED_IN &&
            ci_equals(g_users[i].name, name)) {
            return &g_users[i];
        }
    }
    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        if (g_users[i].in_use && g_users[i].login_stage == STAGE_LOGGED_IN &&
            ci_prefix(name, g_users[i].name)) {
            return &g_users[i];
        }
    }
    return NULL;
}

static nuts_user_t *find_user_by_client_id(int client_id) {
    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        if (g_users[i].in_use && g_users[i].client_id == client_id) {
            return &g_users[i];
        }
    }
    return NULL;
}

/* ---------- VFS Persistence (userfiles/, roomfiles/, mailfiles/, config) ---------- */

static void user_file_path(const char *name, char *out, size_t cap) {
    char low[NUTS_NAME_LEN];
    lower_str(name, low, sizeof(low));
    snprintf(out, cap, "userfiles/%s.D", low);
}

static void mail_file_path(const char *name, char *out, size_t cap) {
    char low[NUTS_NAME_LEN];
    lower_str(name, low, sizeof(low));
    snprintf(out, cap, "mailfiles/%s.M", low);
}

static void room_file_path(const char *room_name, char *out, size_t cap) {
    char low[NUTS_NAME_LEN];
    lower_str(room_name, low, sizeof(low));
    snprintf(out, cap, "roomfiles/%s.R", low);
}

static void board_file_path(const char *room_name, char *out, size_t cap) {
    char low[NUTS_NAME_LEN];
    lower_str(room_name, low, sizeof(low));
    snprintf(out, cap, "roomfiles/%s.B", low);
}

static void save_user_profile(const nuts_user_t *u) {
    if (!u || u->name[0] == '\0') return;
    char path[NUTS_VFS_MAX_PATH];
    user_file_path(u->name, path, sizeof(path));

    const char *room_name = (u->room_idx >= 0 && u->room_idx < g_room_count)
        ? g_rooms[u->room_idx].name : "rccn";

    char buf[1024];
    snprintf(buf, sizeof(buf),
             "name=%s\n"
             "pass=%s\n"
             "level=%d\n"
             "desc=%s\n"
             "room=%s\n"
             "colour=%d\n"
             "hw_auth=%d\n"
             "pubkey_fp=%s\n"
             "rssi=%d\n"
             "snr=%d\n"
             "hops=%d\n"
             "total_login=%u\n",
             u->name,
             u->pass_hash,
             u->level,
             u->desc,
             room_name,
             u->colour_mode,
             u->hw_auth,
             u->pubkey_fp,
             u->rssi,
             u->snr,
             u->hops,
             u->total_login);
    nuts_vfs_write_str(path, buf);
}

static int load_user_profile(const char *name, nuts_user_t *out) {
    char path[NUTS_VFS_MAX_PATH];
    user_file_path(name, path, sizeof(path));

    char buf[1024];
    if (nuts_vfs_read(path, buf, sizeof(buf)) < 0) return 0;

    out->level = LEVEL_USER;
    out->colour_mode = NUTS_COLOUR_TILDE;
    out->room_idx = 0;
    out->hw_auth = 0;
    out->pubkey_fp[0] = '\0';
    out->rssi = 0;
    out->snr = 0;
    out->hops = 0;
    strncpy(out->desc, "is hanging out on the RCCN backbone.", sizeof(out->desc) - 1);

    char *line = buf;
    while (line && *line) {
        char *nl = strchr(line, '\n');
        if (nl) *nl = '\0';
        char *eq = strchr(line, '=');
        if (eq) {
            *eq = '\0';
            const char *k = line;
            const char *v = eq + 1;
            if (strcmp(k, "name") == 0) {
                strncpy(out->name, v, sizeof(out->name) - 1);
                out->name[sizeof(out->name) - 1] = '\0';
            } else if (strcmp(k, "pass") == 0) {
                strncpy(out->pass_hash, v, sizeof(out->pass_hash) - 1);
                out->pass_hash[sizeof(out->pass_hash) - 1] = '\0';
            } else if (strcmp(k, "level") == 0) {
                int lv = atoi(v);
                if (lv >= LEVEL_NEW && lv <= LEVEL_GOD) out->level = lv;
            } else if (strcmp(k, "desc") == 0) {
                strncpy(out->desc, v, sizeof(out->desc) - 1);
                out->desc[sizeof(out->desc) - 1] = '\0';
            } else if (strcmp(k, "room") == 0) {
                int r = find_room(v);
                if (r >= 0) out->room_idx = r;
            } else if (strcmp(k, "colour") == 0) {
                out->colour_mode = atoi(v);
            } else if (strcmp(k, "hw_auth") == 0) {
                out->hw_auth = atoi(v) ? 1 : 0;
            } else if (strcmp(k, "pubkey_fp") == 0) {
                strncpy(out->pubkey_fp, v, sizeof(out->pubkey_fp) - 1);
                out->pubkey_fp[sizeof(out->pubkey_fp) - 1] = '\0';
            } else if (strcmp(k, "rssi") == 0) {
                out->rssi = atoi(v);
            } else if (strcmp(k, "snr") == 0) {
                out->snr = atoi(v);
            } else if (strcmp(k, "hops") == 0) {
                out->hops = atoi(v);
            } else if (strcmp(k, "total_login") == 0) {
                out->total_login = (uint32_t)strtoul(v, NULL, 10);
            }
        }
        line = nl ? (nl + 1) : NULL;
    }
    return 1;
}

static void save_room_file(const nuts_room_t *r) {
    char path[NUTS_VFS_MAX_PATH];
    room_file_path(r->name, path, sizeof(path));

    char exits_buf[160];
    exits_buf[0] = '\0';
    for (int i = 0; i < r->exit_count; i++) {
        if (i > 0) strncat(exits_buf, ",", sizeof(exits_buf) - strlen(exits_buf) - 1);
        strncat(exits_buf, r->exits[i], sizeof(exits_buf) - strlen(exits_buf) - 1);
    }

    char buf[768];
    snprintf(buf, sizeof(buf),
             "name=%s\n"
             "title=%s\n"
             "desc=%s\n"
             "topic=%s\n"
             "exits=%s\n"
             "private=%d\n",
             r->name, r->title, r->desc, r->topic, exits_buf, r->is_private);
    nuts_vfs_write_str(path, buf);
}

static void load_room_overrides(nuts_room_t *r) {
    char path[NUTS_VFS_MAX_PATH];
    room_file_path(r->name, path, sizeof(path));
    char buf[768];
    if (nuts_vfs_read(path, buf, sizeof(buf)) < 0) {
        save_room_file(r);
        return;
    }
    char *line = buf;
    while (line && *line) {
        char *nl = strchr(line, '\n');
        if (nl) *nl = '\0';
        char *eq = strchr(line, '=');
        if (eq) {
            *eq = '\0';
            if (strcmp(line, "topic") == 0) {
                strncpy(r->topic, eq + 1, sizeof(r->topic) - 1);
                r->topic[sizeof(r->topic) - 1] = '\0';
            } else if (strcmp(line, "desc") == 0) {
                strncpy(r->desc, eq + 1, sizeof(r->desc) - 1);
                r->desc[sizeof(r->desc) - 1] = '\0';
            } else if (strcmp(line, "private") == 0) {
                r->is_private = atoi(eq + 1) ? 1 : 0;
            }
        }
        line = nl ? (nl + 1) : NULL;
    }
}

static int count_unread_mail(const char *username) {
    char path[NUTS_VFS_MAX_PATH];
    mail_file_path(username, path, sizeof(path));
    char buf[4096];
    if (nuts_vfs_read(path, buf, sizeof(buf)) <= 0) return 0;

    int unread = 0;
    char *line = buf;
    while (line && *line) {
        char *nl = strchr(line, '\n');
        if (line[0] == 'U' && line[1] == '|') unread++;
        line = nl ? (nl + 1) : NULL;
    }
    return unread;
}

static void add_default_room(const char *name, const char *title, const char *desc,
                             const char *topic, const char *const *exits, int exit_count) {
    if (g_room_count >= NUTS_MAX_ROOMS) return;
    nuts_room_t *r = &g_rooms[g_room_count++];
    memset(r, 0, sizeof(*r));
    strncpy(r->name, name, sizeof(r->name) - 1);
    strncpy(r->title, title, sizeof(r->title) - 1);
    strncpy(r->desc, desc, sizeof(r->desc) - 1);
    strncpy(r->topic, topic, sizeof(r->topic) - 1);
    r->exit_count = exit_count > NUTS_MAX_EXITS ? NUTS_MAX_EXITS : exit_count;
    for (int i = 0; i < r->exit_count; i++) {
        strncpy(r->exits[i], exits[i], NUTS_NAME_LEN - 1);
    }
    load_room_overrides(r);
}

static void init_default_world(void) {
    g_room_count = 0;

    static const char *const rccn_exits[]  = { "ist", "ua", "lnec", "radio" };
    static const char *const ist_exits[]   = { "rccn", "lnec" };
    static const char *const ua_exits[]    = { "rccn", "radio" };
    static const char *const lnec_exits[]  = { "rccn", "ist" };
    static const char *const radio_exits[] = { "rccn", "ua" };

    add_default_room(
        "rccn",
        "Backbone RCCN / FCCN Gateway",
        "Humming 64kbps X.25/IP routers and amber VT100 consoles link Lisbon, Coimbra, Aveiro, and Braga across the Rede de Calculo Cientifico Nacional.",
        "Bem-vindos ao Backbone RCCN (FCCN 1996) — .map para explorar",
        rccn_exits, 4);

    add_default_room(
        "ist",
        "Alameda — Terminal SunOS, Instituto Superior Tecnico",
        "Rows of SPARCstations in Pavilhao de Informatica glow through the Lisbon evening. Coffee cups balance beside telnet sessions to Selva.",
        "Selva / IST Alameda — SunOS 4.1.4 & Grogue",
        ist_exits, 2);

    add_default_room(
        "ua",
        "Aveiro — Ria & MOO Bridge, Universidade de Aveiro",
        "Salt breeze drifts in from the Ria de Aveiro past a rack of DECstations bridging LambdaMOO worlds, MOOsaico, and early SAPO web indices.",
        "Aveiro & Minho MOO Bridge — durable-moo <-> durable-nuts",
        ua_exits, 2);

    add_default_room(
        "lnec",
        "Eden — O Primeiro Talker, 1992",
        "A quiet granite hall at Laboratorio Nacional de Engenharia Civil where Virtual Eden first opened its Telnet port before migrating to Coimbra.",
        "Virtual Eden (LNEC 1992) -> Portugal Virtual (Coimbra 1995)",
        lnec_exits, 2);

    add_default_room(
        "radio",
        "Onda Curta — MeshCore 868MHz LoRa Gateway",
        "A rooftop dipole and RAK4631 WisBlock transceiver blink green as ATECC608A-signed EU868 packets hop off-grid into the talker.",
        "868.1MHz EU868 LoRa | ATECC608A P-256 Hardware Auth Active",
        radio_exits, 2);

    if (!nuts_vfs_exists("config")) {
        nuts_vfs_write_str("config",
            "server=cyberia\n"
            "version=3.3.3-wasm\n"
            "default_room=rccn\n"
            "radio_room=radio\n"
            "network=RCCN/FCCN\n");
    }

    char board_path[NUTS_VFS_MAX_PATH];
    board_file_path("rccn", board_path, sizeof(board_path));
    if (!nuts_vfs_exists(board_path)) {
        nuts_vfs_write_str(board_path,
            "sysop|Bem-vindos ao Cyberia (NUTS 3.3.3 WASM). Use .help, .map, .who e .smail!\n"
            "sysop|Nos LoRa MeshCore autenticados via ATECC608A entram automaticamente em 'radio'.\n");
    }

    board_file_path("lnec", board_path, sizeof(board_path));
    if (!nuts_vfs_exists(board_path)) {
        nuts_vfs_write_str(board_path,
            "eden|Em memoria do Virtual Eden (LNEC, 1992), Portugal Virtual e Selva (IST).\n");
    }
}

/* ---------- Display & Room Views ---------- */

static void show_room(nuts_user_t *u) {
    if (!u || u->room_idx < 0 || u->room_idx >= g_room_count) return;
    nuts_room_t *r = &g_rooms[u->room_idx];
    nuts_sock_t *sock = nuts_sock_get(u->sock_slot);
    int is_radio = sock ? sock->is_mesh_radio : 0;

    if (is_radio) {
        write_userf(u, "[%s] %s | Topic: %s\n", r->name, r->title, r->topic);
    } else {
        write_userf(u,
            "\n~OL~FT=== [ %s ] %s ===~RS\n"
            "~FW%s~RS\n"
            "~FYTopic:~RS %s\n",
            r->name, r->title, r->desc, r->topic);
    }

    char exits_line[256];
    exits_line[0] = '\0';
    for (int i = 0; i < r->exit_count; i++) {
        if (i > 0) strncat(exits_line, ", ", sizeof(exits_line) - strlen(exits_line) - 1);
        strncat(exits_line, r->exits[i], sizeof(exits_line) - strlen(exits_line) - 1);
    }
    write_userf(u, "~FGExits:~RS %s\n", exits_line);

    int others = 0;
    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        nuts_user_t *other = &g_users[i];
        if (!other->in_use || other->login_stage != STAGE_LOGGED_IN) continue;
        if (other == u || other->room_idx != u->room_idx) continue;
        if (other->invis && u->level < LEVEL_WIZ) continue;
        if (others == 0) write_user_raw(u, "~FYPresent:~RS ");
        else write_user_raw(u, ", ");
        if (other->hw_auth) {
            write_userf(u, "~OL~FG%s~RS[LoRa %ddBm]", other->name, other->rssi);
        } else {
            write_userf(u, "~OL%s~RS", other->name);
        }
        if (other->afk) write_user_raw(u, "(AFK)");
        others++;
    }
    if (others > 0) write_user_raw(u, "\n");
    else write_user_raw(u, "~FWYou are alone in this room.~RS\n");
}

static void show_login_banner(nuts_user_t *u) {
    nuts_sock_t *sock = nuts_sock_get(u->sock_slot);
    if (sock && sock->is_mesh_radio) {
        write_user_raw(u, "Cyberia (NUTS 3.3.3) LoRa Gateway. Send HELLO/AUTH via ATECC608A.\n");
        return;
    }
    if (u->colour_mode == NUTS_COLOUR_OFF) {
        nuts_sock_tx_push_raw(u->sock_slot, CYBERIA_BANNER_PLAIN_TXT, sizeof(CYBERIA_BANNER_PLAIN_TXT));
    } else {
        nuts_sock_tx_push_raw(u->sock_slot, CYBERIA_BANNER_UTF8_ANS, sizeof(CYBERIA_BANNER_UTF8_ANS));
    }
}

static void finish_login(nuts_user_t *u, int is_new) {
    u->login_stage = STAGE_LOGGED_IN;
    u->login_time = g_now_epoch;
    u->last_input = g_now_epoch;
    u->total_login++;
    save_user_profile(u);

    nuts_sock_t *sock = nuts_sock_get(u->sock_slot);
    int is_radio = sock ? sock->is_mesh_radio : 0;

    if (is_radio) {
        write_userf(u, "NUTS 3.3.3 OK %s [%s] ECC:%s RSSI:%ddBm SNR:%ddB H:%d\n",
                    u->name, g_rooms[u->room_idx].name, u->pubkey_fp,
                    u->rssi, u->snr, u->hops);
    } else {
        write_userf(u, "\n~OL~FGWelcome%s, %s!~RS (Level: ~FY%s~RS)\n",
                    is_new ? " aboard" : " back", u->name, g_level_names[u->level]);
        int unread = count_unread_mail(u->name);
        if (unread > 0) {
            write_userf(u, "~OL~FY*** You have %d unread .smail message(s). Type .rmail to read. ***~RS\n",
                        unread);
        }
    }

    show_room(u);

    if (u->hw_auth) {
        write_room_except(u->room_idx, u,
            "~OL~FG>>> [LoRa 868MHz] %s~RS (~FTATECC608A %s~RS, %ddBm, SNR %ddB, %d hop%s) has entered %s.\n",
            u->name, u->pubkey_fp, u->rssi, u->snr, u->hops, u->hops == 1 ? "" : "s",
            g_rooms[u->room_idx].name);
    } else {
        write_room_except(u->room_idx, u,
            "~OL~FG>>> %s~RS has entered %s.\n", u->name, g_rooms[u->room_idx].name);
    }
    if (is_bridged_room_idx(u->room_idx) || u->hw_auth) {
        emit_bridge_event("join", g_rooms[u->room_idx].name, u, "");
    }
}

/* ---------- Store-and-forward .smail ---------- */

static int deliver_unread_smail_to_user(nuts_user_t *u) {
    if (!u || !u->in_use || u->login_stage != STAGE_LOGGED_IN) return 0;

    char path[NUTS_VFS_MAX_PATH];
    mail_file_path(u->name, path, sizeof(path));

    char buf[4096];
    if (nuts_vfs_read(path, buf, sizeof(buf)) <= 0) return 0;

    char updated[4096];
    updated[0] = '\0';
    int delivered = 0;

    char *line = buf;
    while (line && *line) {
        char *nl = strchr(line, '\n');
        if (nl) *nl = '\0';
        if (line[0] != '\0') {
            if (line[0] == 'U' && line[1] == '|') {
                /* Format: U|<epoch>|<from>|<msg> */
                char *p1 = strchr(line + 2, '|');
                char *p2 = p1 ? strchr(p1 + 1, '|') : NULL;
                if (p1 && p2) {
                    *p1 = '\0';
                    *p2 = '\0';
                    const char *from = p1 + 1;
                    const char *msg = p2 + 1;
                    write_userf(u, "~OL~FY[SMAIL from %s]~RS %s\n", from, msg);
                    delivered++;
                    /* Rewrite as read ('R') */
                    char row[512];
                    snprintf(row, sizeof(row), "R|%s|%s|%s\n", line + 2, from, msg);
                    strncat(updated, row, sizeof(updated) - strlen(updated) - 1);
                }
            } else {
                strncat(updated, line, sizeof(updated) - strlen(updated) - 1);
                strncat(updated, "\n", sizeof(updated) - strlen(updated) - 1);
            }
        }
        line = nl ? (nl + 1) : NULL;
    }

    if (delivered > 0) {
        nuts_vfs_write_str(path, updated);
    }
    return delivered;
}

/* ---------- Commands ---------- */

static void cmd_help(nuts_user_t *u) {
    write_user_raw(u,
        "~OL~FT--- NUTS 3.3.3 Commands (RCCN / MeshCore Edition) ---~RS\n"
        "~FYChat:~RS    <text> (say), ;<act> (.emote), .shout, .tell <user> <msg>, .think, .sing\n"
        "~FYRooms:~RS   .look, .go <room>, .map, .topic [text], .who, .examine [user], .desc [text]\n"
        "~FYBridge:~RS  .moo <msg> (talk to LambdaMOO), .moowho (list online MOO players)\n"
        "~FYMail:~RS    .smail <user> <msg>, .rmail, .from, .dmail [all]\n"
        "~FYBoard:~RS   .read, .write <msg>, .wipe\n"
        "~FYPrefs:~RS   .colour [tilde|ansi|off], .passwd <pw>, .afk [msg], .ignall, .invis, .vis\n"
        "~FYSystem:~RS  .status, .version, .time, .promote/.demote/.boot (WIZ+), .quit\n");
}

static void cmd_who(nuts_user_t *u) {
    write_user_raw(u, "~OL~FT--- Users online on durable-nuts (RCCN) ---~RS\n");
    int count = 0;
    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        nuts_user_t *o = &g_users[i];
        if (!o->in_use || o->login_stage != STAGE_LOGGED_IN) continue;
        if (o->invis && u->level < LEVEL_WIZ && o != u) continue;
        uint32_t idle = g_now_epoch > o->last_input ? (g_now_epoch - o->last_input) : 0;
        if (o->hw_auth) {
            write_userf(u, "~OL~FG%-14s~RS [%-5s] %-5s %4us  ~FTLoRa %ddBm SNR:%d H:%d~RS %s\n",
                        o->name, g_rooms[o->room_idx].name, g_level_names[o->level],
                        idle, o->rssi, o->snr, o->hops, o->afk ? "(AFK)" : o->desc);
        } else {
            write_userf(u, "~OL%-14s~RS [%-5s] %-5s %4us  %s\n",
                        o->name, g_rooms[o->room_idx].name, g_level_names[o->level],
                        idle, o->afk ? "(AFK)" : o->desc);
        }
        count++;
    }
    write_userf(u, "~FYTotal: %d user(s) online.~RS\n", count);
}

static void cmd_map(nuts_user_t *u) {
    write_user_raw(u,
        "~OL~FT--- RCCN 1996 Talker Topology ---~RS\n"
        "  ~OL[ist]~RS Alameda SunOS (IST) <---> ~OL[lnec]~RS Virtual Eden (1992)\n"
        "            \\                             /\n"
        "             +-----> ~OL~FY[rccn]~RS FCCN Hub <----+\n"
        "            /                             \\\n"
        "  ~OL[ua]~RS Aveiro MOO Bridge <---> ~OL~FG[radio]~RS Onda Curta 868MHz LoRa\n");
    for (int i = 0; i < g_room_count; i++) {
        int n = 0;
        for (int j = 0; j < NUTS_MAX_CLIENTS; j++) {
            if (g_users[j].in_use && g_users[j].login_stage == STAGE_LOGGED_IN &&
                g_users[j].room_idx == i && (!g_users[j].invis || u->level >= LEVEL_WIZ)) {
                n++;
            }
        }
        write_userf(u, "  ~FT%-6s~RS (%d) - %s\n", g_rooms[i].name, n, g_rooms[i].title);
    }
}

static void cmd_examine(nuts_user_t *u, const char *arg) {
    nuts_user_t tmp;
    memset(&tmp, 0, sizeof(tmp));
    const nuts_user_t *target = NULL;
    int online = 0;

    if (!arg || arg[0] == '\0') {
        target = u;
        online = 1;
    } else {
        target = find_online_user(arg);
        if (target) {
            online = 1;
        } else if (load_user_profile(arg, &tmp)) {
            target = &tmp;
            online = 0;
        }
    }

    if (!target) {
        write_userf(u, "~FRNo such user '%s'.~RS\n", arg ? arg : "");
        return;
    }

    int unread = count_unread_mail(target->name);
    const char *room_name = (target->room_idx >= 0 && target->room_idx < g_room_count)
        ? g_rooms[target->room_idx].name : "rccn";

    write_userf(u,
        "~OL~FT--- Examine: %s ---~RS\n"
        "  Level:      ~FY%s~RS (%s)\n"
        "  Room:       %s\n"
        "  Desc:       %s\n"
        "  Logins:     %u  |  Unread .smail: %d\n",
        target->name, g_level_names[target->level], online ? "ONLINE" : "OFFLINE",
        room_name, target->desc, target->total_login, unread);

    if (target->hw_auth || target->pubkey_fp[0] != '\0') {
        write_userf(u,
            "  ~OL~FGAuth Mode:  ATECC608A ECDSA P-256 Hardware Element~RS\n"
            "  .pubkey_fp: ~FT%s~RS\n"
            "  .rssi:      %d dBm\n"
            "  .snr:       %d dB\n"
            "  .hops:      %d\n",
            target->pubkey_fp, target->rssi, target->snr, target->hops);
    } else {
        write_user_raw(u, "  Auth Mode:  Telnet/Web (.passwd)\n");
    }
}

static void cmd_go(nuts_user_t *u, const char *arg) {
    if (!arg || arg[0] == '\0') {
        write_user_raw(u, "Usage: .go <room> (use .map to list rooms)\n");
        return;
    }
    int dest = find_room(arg);
    if (dest < 0) {
        write_userf(u, "~FRUnknown room '%s'. Try .map.~RS\n", arg);
        return;
    }
    if (dest == u->room_idx) {
        write_userf(u, "You are already in %s.\n", g_rooms[dest].name);
        return;
    }
    int old = u->room_idx;
    write_room_except(old, u, "~FY<<< %s~RS leaves toward %s.\n", u->name, g_rooms[dest].name);
    if (is_bridged_room_idx(old)) {
        emit_bridge_event("leave", g_rooms[old].name, u, g_rooms[dest].name);
    }
    u->room_idx = dest;
    save_user_profile(u);
    show_room(u);
    write_room_except(dest, u, "~FG>>> %s~RS arrives from %s.\n", u->name, g_rooms[old].name);
    if (is_bridged_room_idx(dest)) {
        emit_bridge_event("join", g_rooms[dest].name, u, g_rooms[old].name);
    }
}

static void cmd_smail(nuts_user_t *u, const char *arg) {
    if (!arg || arg[0] == '\0') {
        write_user_raw(u, "Usage: .smail <user> <message>\n");
        return;
    }
    char target_name[NUTS_NAME_LEN];
    const char *sp = strchr(arg, ' ');
    if (!sp) {
        write_user_raw(u, "Usage: .smail <user> <message>\n");
        return;
    }
    size_t nlen = (size_t)(sp - arg);
    if (nlen >= sizeof(target_name)) nlen = sizeof(target_name) - 1;
    memcpy(target_name, arg, nlen);
    target_name[nlen] = '\0';

    const char *msg = sp + 1;
    while (*msg == ' ') msg++;
    if (*msg == '\0') {
        write_user_raw(u, "Cannot send an empty .smail message.\n");
        return;
    }

    char sanitized[NUTS_NAME_LEN];
    if (!sanitize_username(target_name, sanitized, sizeof(sanitized))) {
        write_user_raw(u, "~FRInvalid recipient name.~RS\n");
        return;
    }

    /* Check user exists (either online or in userfiles/) */
    char upath[NUTS_VFS_MAX_PATH];
    user_file_path(sanitized, upath, sizeof(upath));
    nuts_user_t *online_target = find_online_user(sanitized);
    if (!online_target && !nuts_vfs_exists(upath)) {
        write_userf(u, "~FRNo user '%s' found.~RS\n", sanitized);
        return;
    }
    const char *canon = online_target ? online_target->name : sanitized;

    /* Sanitize '|' and newlines out of message body */
    char clean_msg[256];
    size_t j = 0;
    for (size_t i = 0; msg[i] != '\0' && j + 1 < sizeof(clean_msg); i++) {
        char c = msg[i];
        if (c == '\r' || c == '\n') c = ' ';
        if (c == '|') c = '/';
        clean_msg[j++] = c;
    }
    clean_msg[j] = '\0';

    char mpath[NUTS_VFS_MAX_PATH];
    mail_file_path(canon, mpath, sizeof(mpath));

    char entry[384];
    snprintf(entry, sizeof(entry), "U|%u|%s|%s\n", g_now_epoch, u->name, clean_msg);
    nuts_vfs_append_str(mpath, entry);

    write_userf(u, "~FG.smail queued for %s.~RS\n", canon);

    if (online_target) {
        nuts_sock_t *tsock = nuts_sock_get(online_target->sock_slot);
        if (tsock && tsock->is_mesh_radio) {
            /* Push directly over LoRa within MTU bounds */
            deliver_unread_smail_to_user(online_target);
        } else {
            write_userf(online_target,
                "~OL~FY*** New .smail from %s! Type .rmail to read. ***~RS\n", u->name);
        }
    }
}

static void cmd_rmail(nuts_user_t *u) {
    char mpath[NUTS_VFS_MAX_PATH];
    mail_file_path(u->name, mpath, sizeof(mpath));
    char buf[4096];
    if (nuts_vfs_read(mpath, buf, sizeof(buf)) <= 0) {
        write_user_raw(u, "Your .smail box is empty.\n");
        return;
    }

    write_user_raw(u, "~OL~FT--- Your .smail messages ---~RS\n");
    char updated[4096];
    updated[0] = '\0';
    int idx = 0;
    int changed = 0;

    char *line = buf;
    while (line && *line) {
        char *nl = strchr(line, '\n');
        if (nl) *nl = '\0';
        if (line[0] != '\0' && line[1] == '|') {
            int is_unread = (line[0] == 'U');
            char *p1 = strchr(line + 2, '|');
            char *p2 = p1 ? strchr(p1 + 1, '|') : NULL;
            if (p1 && p2) {
                *p1 = '\0';
                *p2 = '\0';
                idx++;
                write_userf(u, " %s#%d ~FYFrom %s:~RS %s\n",
                            is_unread ? "~OL~FG[NEW]~RS " : "      ",
                            idx, p1 + 1, p2 + 1);
                if (is_unread) changed = 1;
                char row[512];
                snprintf(row, sizeof(row), "R|%s|%s|%s\n", line + 2, p1 + 1, p2 + 1);
                strncat(updated, row, sizeof(updated) - strlen(updated) - 1);
            }
        }
        line = nl ? (nl + 1) : NULL;
    }

    if (idx == 0) write_user_raw(u, "Your .smail box is empty.\n");
    if (changed) nuts_vfs_write_str(mpath, updated);
}

static void cmd_from(nuts_user_t *u) {
    char mpath[NUTS_VFS_MAX_PATH];
    mail_file_path(u->name, mpath, sizeof(mpath));
    char buf[4096];
    if (nuts_vfs_read(mpath, buf, sizeof(buf)) <= 0) {
        write_user_raw(u, "No .smail messages.\n");
        return;
    }
    int idx = 0;
    char *line = buf;
    while (line && *line) {
        char *nl = strchr(line, '\n');
        if (nl) *nl = '\0';
        if (line[0] != '\0' && line[1] == '|') {
            char *p1 = strchr(line + 2, '|');
            char *p2 = p1 ? strchr(p1 + 1, '|') : NULL;
            if (p1 && p2) {
                *p2 = '\0';
                idx++;
                write_userf(u, " #%d [%c] from %s\n", idx, line[0], p1 + 1);
            }
        }
        line = nl ? (nl + 1) : NULL;
    }
}

static void cmd_dmail(nuts_user_t *u) {
    char mpath[NUTS_VFS_MAX_PATH];
    mail_file_path(u->name, mpath, sizeof(mpath));
    nuts_vfs_delete(mpath);
    write_user_raw(u, "~FYAll .smail deleted.~RS\n");
}

static void cmd_read_board(nuts_user_t *u) {
    nuts_room_t *r = &g_rooms[u->room_idx];
    char bpath[NUTS_VFS_MAX_PATH];
    board_file_path(r->name, bpath, sizeof(bpath));
    char buf[4096];
    if (nuts_vfs_read(bpath, buf, sizeof(buf)) <= 0) {
        write_userf(u, "The message board in %s is empty.\n", r->name);
        return;
    }
    write_userf(u, "~OL~FT--- Message Board: %s ---~RS\n", r->name);
    int idx = 0;
    char *line = buf;
    while (line && *line) {
        char *nl = strchr(line, '\n');
        if (nl) *nl = '\0';
        char *sep = strchr(line, '|');
        if (sep) {
            *sep = '\0';
            idx++;
            write_userf(u, " ~FY#%d [%s]:~RS %s\n", idx, line, sep + 1);
        }
        line = nl ? (nl + 1) : NULL;
    }
}

static void cmd_write_board(nuts_user_t *u, const char *arg) {
    if (!arg || arg[0] == '\0') {
        write_user_raw(u, "Usage: .write <message>\n");
        return;
    }
    nuts_room_t *r = &g_rooms[u->room_idx];
    char bpath[NUTS_VFS_MAX_PATH];
    board_file_path(r->name, bpath, sizeof(bpath));

    char clean[256];
    size_t j = 0;
    for (size_t i = 0; arg[i] != '\0' && j + 1 < sizeof(clean); i++) {
        char c = arg[i];
        if (c == '\r' || c == '\n') c = ' ';
        if (c == '|') c = '/';
        clean[j++] = c;
    }
    clean[j] = '\0';

    char entry[320];
    snprintf(entry, sizeof(entry), "%s|%s\n", u->name, clean);
    nuts_vfs_append_str(bpath, entry);
    write_userf(u, "~FGMessage posted to %s board.~RS\n", r->name);
}

static void cmd_tell(nuts_user_t *u, const char *arg) {
    if (!arg || arg[0] == '\0') {
        write_user_raw(u, "Usage: .tell <user> <message>\n");
        return;
    }
    const char *sp = strchr(arg, ' ');
    if (!sp) {
        write_user_raw(u, "Usage: .tell <user> <message>\n");
        return;
    }
    char target_name[NUTS_NAME_LEN];
    size_t nlen = (size_t)(sp - arg);
    if (nlen >= sizeof(target_name)) nlen = sizeof(target_name) - 1;
    memcpy(target_name, arg, nlen);
    target_name[nlen] = '\0';
    const char *msg = sp + 1;
    while (*msg == ' ') msg++;

    nuts_user_t *t = find_online_user(target_name);
    if (!t) {
        write_userf(u, "~FR%s is not online. Try .smail %s <msg>.~RS\n", target_name, target_name);
        return;
    }
    if (t->ignall) {
        write_userf(u, "~FY%s is ignoring all messages.~RS\n", t->name);
        return;
    }
    write_userf(t, "~OL~FM%s tells you:~RS %s\n", u->name, msg);
    write_userf(u, "~FMYou tell %s:~RS %s\n", t->name, msg);
}

static void cmd_say(nuts_user_t *u, const char *msg) {
    if (u->muzzled) {
        write_user_raw(u, "~FRYou are muzzled and cannot speak.~RS\n");
        return;
    }
    if (!msg || msg[0] == '\0') return;
    if (u->hw_auth) {
        write_room_except(u->room_idx, u, "~OL~FG[LoRa] %s says:~RS %s\n", u->name, msg);
        write_userf(u, "You say: %s\n", msg);
    } else {
        write_room_except(u->room_idx, u, "~OL~FT%s says:~RS %s\n", u->name, msg);
        write_userf(u, "~FTYou say:~RS %s\n", msg);
    }
    if (is_bridged_room_idx(u->room_idx)) {
        emit_bridge_event("say", g_rooms[u->room_idx].name, u, msg);
    }
}

static void cmd_emote(nuts_user_t *u, const char *act) {
    if (u->muzzled) {
        write_user_raw(u, "~FRYou are muzzled.~RS\n");
        return;
    }
    if (!act || act[0] == '\0') return;
    write_room_except(u->room_idx, NULL, "~OL~FY%s~RS %s\n", u->name, act);
    if (is_bridged_room_idx(u->room_idx)) {
        emit_bridge_event("emote", g_rooms[u->room_idx].name, u, act);
    }
}

static void cmd_shout(nuts_user_t *u, const char *msg) {
    if (u->muzzled) {
        write_user_raw(u, "~FRYou are muzzled.~RS\n");
        return;
    }
    if (!msg || msg[0] == '\0') {
        write_user_raw(u, "Usage: .shout <message>\n");
        return;
    }
    write_room_except(-1, u, "~OL~FR%s shouts:~RS %s\n", u->name, msg);
    write_userf(u, "~FRYou shout:~RS %s\n", msg);
    emit_bridge_event("shout", g_rooms[u->room_idx].name, u, msg);
}

static void cmd_promote_or_demote(nuts_user_t *u, const char *arg, int delta) {
    if (u->level < LEVEL_WIZ) {
        write_user_raw(u, "~FROnly WIZ or higher can change user levels.~RS\n");
        return;
    }
    if (!arg || arg[0] == '\0') {
        write_userf(u, "Usage: .%s <user>\n", delta > 0 ? "promote" : "demote");
        return;
    }
    nuts_user_t *t = find_online_user(arg);
    if (!t) {
        nuts_user_t offline;
        memset(&offline, 0, sizeof(offline));
        if (!load_user_profile(arg, &offline)) {
            write_userf(u, "~FRUser '%s' not found.~RS\n", arg);
            return;
        }
        int next = offline.level + delta;
        if (next < LEVEL_NEW) next = LEVEL_NEW;
        if (next > u->level) next = u->level;
        offline.level = next;
        save_user_profile(&offline);
        write_userf(u, "~FG%s is now level %s (persisted).~RS\n", offline.name, g_level_names[offline.level]);
        return;
    }
    int next = t->level + delta;
    if (next < LEVEL_NEW) next = LEVEL_NEW;
    if (next > u->level) next = u->level;
    t->level = next;
    save_user_profile(t);
    write_userf(u, "~FG%s is now level %s.~RS\n", t->name, g_level_names[t->level]);
    write_userf(t, "~OL~FYYour level has been changed to %s by %s.~RS\n", g_level_names[t->level], u->name);
}

static void handle_command(nuts_user_t *u, char *line) {
    trim_ws(line);
    if (line[0] == '\0') return;

    if (u->afk) {
        u->afk = 0;
        write_user_raw(u, "~FYWelcome back from AFK.~RS\n");
    }

    if (line[0] == ';' || line[0] == ':') {
        char *act = line + 1;
        while (*act == ' ') act++;
        cmd_emote(u, act);
        return;
    }

    if (line[0] != '.') {
        cmd_say(u, line);
        return;
    }

    char cmd[32];
    char *arg = "";
    char *sp = strchr(line + 1, ' ');
    if (sp) {
        size_t clen = (size_t)(sp - (line + 1));
        if (clen >= sizeof(cmd)) clen = sizeof(cmd) - 1;
        memcpy(cmd, line + 1, clen);
        cmd[clen] = '\0';
        arg = sp + 1;
        while (*arg == ' ') arg++;
    } else {
        strncpy(cmd, line + 1, sizeof(cmd) - 1);
        cmd[sizeof(cmd) - 1] = '\0';
    }

    if (ci_prefix(cmd, "help") || strcmp(cmd, "?") == 0) {
        cmd_help(u);
    } else if (ci_prefix(cmd, "quit") || ci_equals(cmd, "q")) {
        write_user_raw(u, "~OL~FTClosing connection to Backbone RCCN. Ate ja!~RS\n");
        write_room_except(u->room_idx, u, "~FY<<< %s~RS has logged off.\n", u->name);
        save_user_profile(u);
        nuts_sock_mark_closed(u->sock_slot);
    } else if (ci_prefix(cmd, "look") || ci_equals(cmd, "l")) {
        show_room(u);
    } else if (ci_prefix(cmd, "who") || ci_prefix(cmd, "people")) {
        cmd_who(u);
    } else if (ci_prefix(cmd, "map")) {
        cmd_map(u);
    } else if (ci_prefix(cmd, "go")) {
        cmd_go(u, arg);
    } else if (ci_prefix(cmd, "say")) {
        cmd_say(u, arg);
    } else if (ci_prefix(cmd, "emote")) {
        cmd_emote(u, arg);
    } else if (ci_prefix(cmd, "shout")) {
        cmd_shout(u, arg);
    } else if (ci_equals(cmd, "moowho")) {
        emit_bridge_event("moowho", g_rooms[u->room_idx].name, u, "");
    } else if (ci_equals(cmd, "moo")) {
        if (u->muzzled) {
            write_user_raw(u, "~FRYou are muzzled.~RS\n");
        } else if (arg[0] == '\0') {
            write_user_raw(u, "Usage: .moo <message> (relays to LambdaMOO players)\n");
        } else {
            emit_bridge_event("moo", g_rooms[u->room_idx].name, u, arg);
            write_userf(u, "~OL~FM[MOO Bridge]~RS You send to LambdaMOO: %s\n", arg);
        }
    } else if (ci_prefix(cmd, "tell")) {
        cmd_tell(u, arg);
    } else if (ci_prefix(cmd, "think")) {
        write_room_except(u->room_idx, NULL, "~FT%s thinks . o O ( %s )~RS\n", u->name, arg);
    } else if (ci_prefix(cmd, "sing")) {
        write_room_except(u->room_idx, NULL, "~FM%s sings o/~ %s o/~ ~RS\n", u->name, arg);
    } else if (ci_prefix(cmd, "examine") || ci_equals(cmd, "ex")) {
        cmd_examine(u, arg);
    } else if (ci_prefix(cmd, "smail")) {
        cmd_smail(u, arg);
    } else if (ci_prefix(cmd, "rmail")) {
        cmd_rmail(u);
    } else if (ci_prefix(cmd, "from")) {
        cmd_from(u);
    } else if (ci_prefix(cmd, "dmail")) {
        cmd_dmail(u);
    } else if (ci_prefix(cmd, "read")) {
        cmd_read_board(u);
    } else if (ci_prefix(cmd, "write")) {
        cmd_write_board(u, arg);
    } else if (ci_prefix(cmd, "wipe")) {
        if (u->level < LEVEL_SUPER) {
            write_user_raw(u, "~FROnly SUPER or higher can wipe room boards.~RS\n");
        } else {
            char bpath[NUTS_VFS_MAX_PATH];
            board_file_path(g_rooms[u->room_idx].name, bpath, sizeof(bpath));
            nuts_vfs_delete(bpath);
            write_userf(u, "~FYBoard in %s wiped.~RS\n", g_rooms[u->room_idx].name);
        }
    } else if (ci_prefix(cmd, "topic")) {
        nuts_room_t *r = &g_rooms[u->room_idx];
        if (arg[0] == '\0') {
            write_userf(u, "~FYCurrent topic:~RS %s\n", r->topic);
        } else {
            strncpy(r->topic, arg, sizeof(r->topic) - 1);
            r->topic[sizeof(r->topic) - 1] = '\0';
            save_room_file(r);
            write_room_except(u->room_idx, NULL, "~FY%s changed the topic to:~RS %s\n", u->name, r->topic);
        }
    } else if (ci_prefix(cmd, "desc")) {
        if (arg[0] == '\0') {
            write_userf(u, "Your description: %s\n", u->desc);
        } else {
            strncpy(u->desc, arg, sizeof(u->desc) - 1);
            u->desc[sizeof(u->desc) - 1] = '\0';
            save_user_profile(u);
            write_user_raw(u, "~FGDescription updated.~RS\n");
        }
    } else if (ci_prefix(cmd, "passwd")) {
        if (u->hw_auth) {
            write_user_raw(u, "~FTAccount is bound to ATECC608A hardware key; .passwd disabled.~RS\n");
        } else if (strlen(arg) < 3) {
            write_user_raw(u, "Usage: .passwd <new_password> (at least 3 chars)\n");
        } else {
            hash_password(arg, u->pass_hash, sizeof(u->pass_hash));
            save_user_profile(u);
            write_user_raw(u, "~FGPassword updated.~RS\n");
        }
    } else if (ci_prefix(cmd, "colour") || ci_prefix(cmd, "color")) {
        if (ci_equals(arg, "off")) u->colour_mode = NUTS_COLOUR_OFF;
        else if (ci_equals(arg, "ansi")) u->colour_mode = NUTS_COLOUR_ANSI;
        else if (ci_equals(arg, "tilde")) u->colour_mode = NUTS_COLOUR_TILDE;
        else u->colour_mode = (u->colour_mode + 1) % 3;
        save_user_profile(u);
        const char *mode_name = u->colour_mode == NUTS_COLOUR_OFF ? "OFF" :
                                (u->colour_mode == NUTS_COLOUR_ANSI ? "ANSI" : "TILDE");
        write_userf(u, "Colour mode set to %s.\n", mode_name);
    } else if (ci_prefix(cmd, "afk")) {
        u->afk = 1;
        strncpy(u->afk_msg, arg[0] ? arg : "Away from keyboard", sizeof(u->afk_msg) - 1);
        write_room_except(u->room_idx, NULL, "~FY%s goes AFK (%s).~RS\n", u->name, u->afk_msg);
    } else if (ci_prefix(cmd, "ignall")) {
        u->ignall = !u->ignall;
        write_userf(u, "Ignore all: %s.\n", u->ignall ? "ON" : "OFF");
    } else if (ci_prefix(cmd, "invis")) {
        if (u->level < LEVEL_WIZ) write_user_raw(u, "~FROnly WIZ+ can go invisible.~RS\n");
        else { u->invis = 1; write_user_raw(u, "~FTYou fade from view.~RS\n"); }
    } else if (ci_prefix(cmd, "vis")) {
        u->invis = 0;
        write_user_raw(u, "~FTYou are visible again.~RS\n");
    } else if (ci_prefix(cmd, "promote")) {
        cmd_promote_or_demote(u, arg, 1);
    } else if (ci_prefix(cmd, "demote")) {
        cmd_promote_or_demote(u, arg, -1);
    } else if (ci_prefix(cmd, "muzzle")) {
        if (u->level < LEVEL_WIZ) write_user_raw(u, "~FRWIZ+ only.~RS\n");
        else {
            nuts_user_t *t = find_online_user(arg);
            if (!t) write_user_raw(u, "~FRUser not online.~RS\n");
            else { t->muzzled = 1; write_userf(u, "%s muzzled.\n", t->name); write_user_raw(t, "~FRYou have been muzzled.~RS\n"); }
        }
    } else if (ci_prefix(cmd, "unmuzzle")) {
        if (u->level < LEVEL_WIZ) write_user_raw(u, "~FRWIZ+ only.~RS\n");
        else {
            nuts_user_t *t = find_online_user(arg);
            if (!t) write_user_raw(u, "~FRUser not online.~RS\n");
            else { t->muzzled = 0; write_userf(u, "%s unmuzzled.\n", t->name); write_user_raw(t, "~FGYou have been unmuzzled.~RS\n"); }
        }
    } else if (ci_prefix(cmd, "boot")) {
        if (u->level < LEVEL_WIZ) write_user_raw(u, "~FRWIZ+ only.~RS\n");
        else {
            nuts_user_t *t = find_online_user(arg);
            if (!t) write_user_raw(u, "~FRUser not online.~RS\n");
            else {
                write_userf(t, "~FRYou have been booted by %s.~RS\n", u->name);
                nuts_sock_mark_closed(t->sock_slot);
                write_userf(u, "Booted %s.\n", t->name);
            }
        }
    } else if (ci_prefix(cmd, "version")) {
        write_userf(u, "~OL~FT%s~RS\n", NUTS_VERSION_STR);
    } else if (ci_prefix(cmd, "status")) {
        int online = 0, radios = 0;
        for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
            if (g_users[i].in_use && g_users[i].login_stage == STAGE_LOGGED_IN) {
                online++;
                if (g_users[i].hw_auth) radios++;
            }
        }
        uint32_t up = g_now_epoch > g_boot_epoch ? (g_now_epoch - g_boot_epoch) : 0;
        write_userf(u, "~OL~FT%s~RS\n  Uptime: %us | Rooms: %d | Online: %d (%d MeshCore LoRa)\n",
                    NUTS_VERSION_STR, up, g_room_count, online, radios);
    } else if (ci_prefix(cmd, "time")) {
        write_userf(u, "Talker epoch: %u (uptime %us)\n",
                    g_now_epoch, g_now_epoch > g_boot_epoch ? (g_now_epoch - g_boot_epoch) : 0);
    } else {
        write_userf(u, "~FRUnknown command '.%s'. Type .help for a list of commands.~RS\n", cmd);
    }
}

/* ---------- Login Flow ---------- */

static void handle_login_line(nuts_user_t *u, char *line) {
    trim_ws(line);

    if (u->login_stage == STAGE_NAME) {
        if (line[0] == '\0') {
            write_user_raw(u, "Give me a name: ");
            return;
        }
        char clean[NUTS_NAME_LEN];
        if (!sanitize_username(line, clean, sizeof(clean))) {
            write_user_raw(u, "Name must be 2-16 alphanumeric characters.\nGive me a name: ");
            return;
        }
        if (find_online_user(clean) != NULL) {
            write_userf(u, "~FR%s is already logged in.~RS\nGive me a name: ", clean);
            return;
        }

        nuts_user_t loaded;
        memset(&loaded, 0, sizeof(loaded));
        if (load_user_profile(clean, &loaded)) {
            if (loaded.hw_auth) {
                write_userf(u,
                    "~FR%s is bound to an ATECC608A hardware key (.pubkey_fp %s) and must authenticate over /nuts/mesh.~RS\n"
                    "Give me a name: ", loaded.name, loaded.pubkey_fp);
                return;
            }
            strncpy(u->name, loaded.name, sizeof(u->name) - 1);
            strncpy(u->pass_hash, loaded.pass_hash, sizeof(u->pass_hash) - 1);
            strncpy(u->desc, loaded.desc, sizeof(u->desc) - 1);
            u->level = loaded.level;
            u->room_idx = loaded.room_idx;
            u->colour_mode = loaded.colour_mode;
            u->total_login = loaded.total_login;
            u->login_stage = STAGE_PASS;
            write_user_raw(u, "Give me a password: ");
        } else {
            strncpy(u->name, clean, sizeof(u->name) - 1);
            u->level = ci_equals(clean, "sysop") ? LEVEL_GOD : LEVEL_USER;
            u->room_idx = 0; /* rccn */
            strncpy(u->desc, "is exploring the 1996 RCCN backbone.", sizeof(u->desc) - 1);
            u->login_stage = STAGE_NEW_PASS;
            write_userf(u, "New user '~OL%s~RS'. Choose a password: ", u->name);
        }
        return;
    }

    if (u->login_stage == STAGE_PASS) {
        char hashed[32];
        hash_password(line, hashed, sizeof(hashed));
        if (strcmp(hashed, u->pass_hash) != 0) {
            write_user_raw(u, "~FRIncorrect password.~RS\nGive me a name: ");
            u->name[0] = '\0';
            u->login_stage = STAGE_NAME;
            return;
        }
        finish_login(u, 0);
        return;
    }

    if (u->login_stage == STAGE_NEW_PASS) {
        if (strlen(line) < 3) {
            write_user_raw(u, "Password too short (min 3 chars). Choose a password: ");
            return;
        }
        hash_password(line, u->pass_hash, sizeof(u->pass_hash));
        finish_login(u, 1);
    }
}

static void pump_client_rx(nuts_user_t *u) {
    char line[512];
    while (u->in_use && !nuts_sock_get(u->sock_slot)->closed &&
           nuts_sock_rx_pop_line(u->sock_slot, line, sizeof(line))) {
        u->last_input = g_now_epoch;
        if (u->login_stage == STAGE_LOGGED_IN) {
            handle_command(u, line);
        } else {
            handle_login_line(u, line);
        }
    }
}

/* ---------- Public Core API ---------- */

int nuts_core_init(void) {
    nuts_sock_reset_all();
    memset(g_users, 0, sizeof(g_users));
    g_bridge_head = 0;
    g_bridge_count = 0;
    init_default_world();
    g_boot_epoch = g_now_epoch;
    g_initialized = 1;
    return 1;
}

int nuts_core_tick(uint32_t now_epoch) {
    if (!g_initialized) nuts_core_init();
    if (now_epoch > 0) {
        if (g_boot_epoch == 836179200u && now_epoch > 1000000000u) {
            g_boot_epoch = now_epoch;
        }
        g_now_epoch = now_epoch;
    }

    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        nuts_user_t *u = &g_users[i];
        if (!u->in_use) continue;
        nuts_sock_t *s = nuts_sock_get(u->sock_slot);
        if (!s || s->closed) continue;

        pump_client_rx(u);

        uint32_t idle = g_now_epoch > u->last_input ? (g_now_epoch - u->last_input) : 0;
        if (u->login_stage != STAGE_LOGGED_IN && idle >= LOGIN_TIMEOUT_SECS) {
            write_user_raw(u, "\n~FRLogin timed out.~RS\n");
            nuts_sock_mark_closed(u->sock_slot);
        } else if (u->login_stage == STAGE_LOGGED_IN && idle >= IDLE_TIMEOUT_SECS) {
            write_user_raw(u, "\n~FYIdle timeout reached. Disconnecting.~RS\n");
            write_room_except(u->room_idx, u, "~FY<<< %s~RS timed out.\n", u->name);
            save_user_profile(u);
            nuts_sock_mark_closed(u->sock_slot);
        }
    }
    return 1;
}

int nuts_core_connect(int client_id, const char *remote_label, int is_mesh_radio) {
    if (!g_initialized) nuts_core_init();
    if (find_user_by_client_id(client_id) != NULL) return 0;

    int sock_slot = nuts_sock_open(client_id, remote_label, is_mesh_radio);
    if (sock_slot < 0) return 0;

    int user_slot = -1;
    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        if (!g_users[i].in_use) {
            user_slot = i;
            break;
        }
    }
    if (user_slot < 0) {
        nuts_sock_release(sock_slot);
        return 0;
    }

    nuts_user_t *u = &g_users[user_slot];
    memset(u, 0, sizeof(*u));
    u->in_use = 1;
    u->sock_slot = sock_slot;
    u->client_id = client_id;
    u->login_stage = STAGE_NAME;
    u->colour_mode = is_mesh_radio ? NUTS_COLOUR_OFF : NUTS_COLOUR_TILDE;
    u->last_input = g_now_epoch;

    if (!is_mesh_radio) {
        show_login_banner(u);
    }
    return 1;
}

int nuts_core_disconnect(int client_id) {
    nuts_user_t *u = find_user_by_client_id(client_id);
    if (!u) return 0;

    if (u->login_stage == STAGE_LOGGED_IN) {
        nuts_sock_t *s = nuts_sock_get(u->sock_slot);
        if (s && !s->closed) {
            write_room_except(u->room_idx, u, "~FY<<< %s~RS disconnected.\n", u->name);
        }
        if (is_bridged_room_idx(u->room_idx) || u->hw_auth) {
            emit_bridge_event("leave", g_rooms[u->room_idx].name, u, "disconnected");
        }
        save_user_profile(u);
    }
    nuts_sock_release(u->sock_slot);
    memset(u, 0, sizeof(*u));
    return 1;
}

int nuts_core_rx(int client_id, const uint8_t *data, size_t len) {
    nuts_user_t *u = find_user_by_client_id(client_id);
    if (!u) return -1;
    int pushed = nuts_sock_rx_push(u->sock_slot, data, len);
    if (pushed > 0) {
        pump_client_rx(u);
    }
    return pushed;
}

int nuts_core_tx_pop(int client_id, uint8_t *out_buf, size_t max_len) {
    nuts_user_t *u = find_user_by_client_id(client_id);
    if (!u) return 0;
    return nuts_sock_tx_pop(u->sock_slot, out_buf, max_len);
}

int nuts_core_auth_ecc(int client_id, const char *pubkey_fp, const char *callsign,
                       int rssi, int snr, int hops) {
    if (!g_initialized) nuts_core_init();
    if (!pubkey_fp || pubkey_fp[0] == '\0' || !callsign || callsign[0] == '\0') return 0;

    nuts_user_t *u = find_user_by_client_id(client_id);
    if (!u) return 0;

    char clean_call[NUTS_NAME_LEN];
    if (!sanitize_username(callsign, clean_call, sizeof(clean_call))) {
        write_user_raw(u, "AUTH_ERR invalid callsign\n");
        return 0;
    }

    /* Kick any stale duplicate session for the same hardware callsign */
    nuts_user_t *existing = find_online_user(clean_call);
    if (existing && existing != u) {
        if (existing->hw_auth && strcmp(existing->pubkey_fp, pubkey_fp) == 0) {
            nuts_sock_mark_closed(existing->sock_slot);
        } else {
            write_user_raw(u, "AUTH_ERR callsign in use by different identity\n");
            return 0;
        }
    }

    nuts_user_t stored;
    memset(&stored, 0, sizeof(stored));
    int existed = load_user_profile(clean_call, &stored);
    int is_new = 0;

    if (existed) {
        /* Reject if account is bound to a different ATECC608A key */
        if (stored.pubkey_fp[0] != '\0' && strcmp(stored.pubkey_fp, pubkey_fp) != 0) {
            write_user_raw(u, "AUTH_ERR pubkey fingerprint mismatch for callsign\n");
            return 0;
        }
        strncpy(u->name, stored.name, sizeof(u->name) - 1);
        strncpy(u->desc, stored.desc, sizeof(u->desc) - 1);
        u->level = stored.level;
        u->total_login = stored.total_login;
    } else {
        is_new = 1;
        strncpy(u->name, clean_call, sizeof(u->name) - 1);
        strncpy(u->desc, "is transmitting over 868MHz MeshCore LoRa (ATECC608A).",
                sizeof(u->desc) - 1);
        u->level = LEVEL_USER;
        u->total_login = 0;
    }

    int radio_room = find_room("radio");
    u->room_idx = radio_room >= 0 ? radio_room : 0;
    u->hw_auth = 1;
    strncpy(u->pubkey_fp, pubkey_fp, sizeof(u->pubkey_fp) - 1);
    u->pubkey_fp[sizeof(u->pubkey_fp) - 1] = '\0';
    u->rssi = rssi;
    u->snr = snr;
    u->hops = hops;
    u->pass_hash[0] = '\0'; /* Hardware-authenticated: bypass cleartext .passwd */

    finish_login(u, is_new);

    /* Automatic store-and-forward .smail delivery on radio auth */
    deliver_unread_smail_to_user(u);
    return 1;
}

int nuts_core_deliver_smail(int client_id) {
    nuts_user_t *u = find_user_by_client_id(client_id);
    if (!u) return 0;
    return deliver_unread_smail_to_user(u);
}

int nuts_core_client_is_closed(int client_id) {
    nuts_user_t *u = find_user_by_client_id(client_id);
    if (!u) return 1;
    nuts_sock_t *s = nuts_sock_get(u->sock_slot);
    return (!s || s->closed) ? 1 : 0;
}

int nuts_core_radio_status_json(uint8_t *out_buf, size_t max_len) {
    if (!out_buf || max_len < 4) return 0;
    size_t pos = 0;
    out_buf[pos++] = '[';
    int first = 1;

    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        nuts_user_t *u = &g_users[i];
        if (!u->in_use || u->login_stage != STAGE_LOGGED_IN || !u->hw_auth) continue;
        nuts_sock_t *s = nuts_sock_get(u->sock_slot);
        if (!s || s->closed) continue;

        char item[256];
        int unread = count_unread_mail(u->name);
        const char *room = (u->room_idx >= 0 && u->room_idx < g_room_count)
            ? g_rooms[u->room_idx].name : "radio";
        int n = snprintf(item, sizeof(item),
                         "%s{\"callsign\":\"%s\",\"room\":\"%s\",\"pubkey_fp\":\"%s\","
                         "\"rssi\":%d,\"snr\":%d,\"hops\":%d,\"unread_mail\":%d}",
                         first ? "" : ",", u->name, room, u->pubkey_fp,
                         u->rssi, u->snr, u->hops, unread);
        if (n <= 0 || pos + (size_t)n + 2 >= max_len) break;
        memcpy(out_buf + pos, item, (size_t)n);
        pos += (size_t)n;
        first = 0;
    }

    out_buf[pos++] = ']';
    out_buf[pos] = '\0';
    return (int)pos;
}

int nuts_core_users_json(uint8_t *out_buf, size_t max_len) {
    if (!out_buf || max_len < 4) return 0;
    size_t pos = 0;
    out_buf[pos++] = '[';
    int first = 1;

    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        nuts_user_t *u = &g_users[i];
        if (!u->in_use || u->login_stage != STAGE_LOGGED_IN || u->invis) continue;
        nuts_sock_t *s = nuts_sock_get(u->sock_slot);
        if (!s || s->closed) continue;

        char item[320];
        const char *room = (u->room_idx >= 0 && u->room_idx < g_room_count)
            ? g_rooms[u->room_idx].name : "rccn";
        int n = snprintf(item, sizeof(item),
                         "%s{\"name\":\"%s\",\"room\":\"%s\",\"level\":\"%s\","
                         "\"hw_auth\":%d,\"pubkey_fp\":\"%s\",\"rssi\":%d,\"snr\":%d,\"hops\":%d}",
                         first ? "" : ",", u->name, room, g_level_names[u->level],
                         u->hw_auth ? 1 : 0, u->pubkey_fp, u->rssi, u->snr, u->hops);
        if (n <= 0 || pos + (size_t)n + 2 >= max_len) break;
        memcpy(out_buf + pos, item, (size_t)n);
        pos += (size_t)n;
        first = 0;
    }

    out_buf[pos++] = ']';
    out_buf[pos] = '\0';
    return (int)pos;
}

int nuts_core_bridge_pop(uint8_t *out_buf, size_t max_len) {
    if (!out_buf || max_len == 0 || g_bridge_count <= 0) return 0;
    const char *ev = g_bridge_queue[g_bridge_head];
    size_t len = strlen(ev);
    if (len >= max_len) len = max_len - 1;
    memcpy(out_buf, ev, len);
    out_buf[len] = '\0';
    g_bridge_head = (g_bridge_head + 1) % BRIDGE_QUEUE_CAP;
    g_bridge_count--;
    return (int)len;
}

int nuts_core_bridge_inject(const char *room_name, const char *sender,
                            const char *text, int is_emote) {
    if (!g_initialized || !sender || !text || text[0] == '\0') return 0;
    int delivered = 0;
    int broadcast_both = (!room_name || room_name[0] == '\0' || strcmp(room_name, "*") == 0);
    int target_room = broadcast_both ? -1 : find_room(room_name);
    if (!broadcast_both && target_room < 0) return 0;

    for (int i = 0; i < NUTS_MAX_CLIENTS; i++) {
        nuts_user_t *u = &g_users[i];
        if (!u->in_use || u->login_stage != STAGE_LOGGED_IN || u->ignall) continue;
        if (broadcast_both) {
            if (!is_bridged_room_idx(u->room_idx)) continue;
        } else if (u->room_idx != target_room) {
            continue;
        }
        if (is_emote) {
            write_userf(u, "~OL~FM[MOO] %s~RS %s\n", sender, text);
        } else {
            write_userf(u, "~OL~FM[MOO] %s says:~RS %s\n", sender, text);
        }
        delivered++;
    }
    return delivered;
}

int nuts_core_bridge_notice(int client_id, const char *text) {
    nuts_user_t *u = find_user_by_client_id(client_id);
    if (!u || !text) return 0;
    write_user_raw(u, text);
    return 1;
}

int nuts_core_bridge_smail(const char *sender, const char *target_user, const char *text) {
    if (!g_initialized || !sender || !target_user || !text || text[0] == '\0') return 0;

    char sanitized[NUTS_NAME_LEN];
    if (!sanitize_username(target_user, sanitized, sizeof(sanitized))) return 0;

    char upath[NUTS_VFS_MAX_PATH];
    user_file_path(sanitized, upath, sizeof(upath));
    nuts_user_t *online_target = find_online_user(sanitized);
    if (!online_target && !nuts_vfs_exists(upath)) return 0;
    const char *canon = online_target ? online_target->name : sanitized;

    char clean_sender[32];
    snprintf(clean_sender, sizeof(clean_sender), "MOO:%s", sender);
    for (size_t i = 0; clean_sender[i] != '\0'; i++) {
        if (clean_sender[i] == '|' || clean_sender[i] == '\r' || clean_sender[i] == '\n') {
            clean_sender[i] = '_';
        }
    }

    char clean_msg[256];
    size_t j = 0;
    for (size_t i = 0; text[i] != '\0' && j + 1 < sizeof(clean_msg); i++) {
        char c = text[i];
        if (c == '\r' || c == '\n') c = ' ';
        if (c == '|') c = '/';
        clean_msg[j++] = c;
    }
    clean_msg[j] = '\0';

    char mpath[NUTS_VFS_MAX_PATH];
    mail_file_path(canon, mpath, sizeof(mpath));

    char entry[384];
    snprintf(entry, sizeof(entry), "U|%u|%s|%s\n", g_now_epoch, clean_sender, clean_msg);
    nuts_vfs_append_str(mpath, entry);

    if (online_target) {
        nuts_sock_t *tsock = nuts_sock_get(online_target->sock_slot);
        if (tsock && tsock->is_mesh_radio) {
            deliver_unread_smail_to_user(online_target);
        } else {
            write_userf(online_target,
                "~OL~FY*** New .smail from %s! Type .rmail to read. ***~RS\n", clean_sender);
        }
    }
    return 1;
}
