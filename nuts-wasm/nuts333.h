#ifndef NUTS333_H
#define NUTS333_H

#include <stddef.h>
#include <stdint.h>

#include "nuts_sock.h"

#define NUTS_VERSION_STR   "NUTS 3.3.3-wasm (Cyberia / durable-nuts)"
#define NUTS_MAX_ROOMS     16
#define NUTS_MAX_EXITS     6
#define NUTS_NAME_LEN      24
#define NUTS_DESC_LEN      80
#define NUTS_TOPIC_LEN     96
#define NUTS_FP_LEN        65

/* Classic NUTS 3.3.3 user levels */
#define LEVEL_NEW    0
#define LEVEL_USER   1
#define LEVEL_SUPER  2
#define LEVEL_WIZ    3
#define LEVEL_ARCH   4
#define LEVEL_GOD    5

/* Login state machine */
#define STAGE_NAME      0
#define STAGE_PASS      1
#define STAGE_NEW_PASS  2
#define STAGE_LOGGED_IN 3

typedef struct {
    char name[NUTS_NAME_LEN];
    char title[80];
    char desc[256];
    char topic[NUTS_TOPIC_LEN];
    char exits[NUTS_MAX_EXITS][NUTS_NAME_LEN];
    int exit_count;
    int is_private;
} nuts_room_t;

typedef struct {
    int in_use;
    int sock_slot;
    int client_id;
    int login_stage;

    char name[NUTS_NAME_LEN];
    char pass_hash[32];
    char desc[NUTS_DESC_LEN];
    char afk_msg[NUTS_DESC_LEN];
    int level;
    int room_idx;

    int colour_mode;
    int ignall;
    int invis;
    int muzzled;
    int afk;

    uint32_t login_time;
    uint32_t last_input;
    uint32_t total_login;

    /* ATECC608A hardware authentication & LoRa radio telemetry */
    int hw_auth;
    char pubkey_fp[NUTS_FP_LEN];
    int rssi;
    int snr;
    int hops;
} nuts_user_t;

/* Core engine API */
int nuts_core_init(void);
int nuts_core_tick(uint32_t now_epoch);
int nuts_core_connect(int client_id, const char *remote_label, int is_mesh_radio);
int nuts_core_disconnect(int client_id);
int nuts_core_rx(int client_id, const uint8_t *data, size_t len);
int nuts_core_tx_pop(int client_id, uint8_t *out_buf, size_t max_len);
int nuts_core_auth_ecc(int client_id, const char *pubkey_fp, const char *callsign,
                       int rssi, int snr, int hops);
int nuts_core_deliver_smail(int client_id);
int nuts_core_client_is_closed(int client_id);
int nuts_core_radio_status_json(uint8_t *out_buf, size_t max_len);
int nuts_core_users_json(uint8_t *out_buf, size_t max_len);

/* Cross-world Durable Object RPC bridge (LambdaMOO <-> NUTS / LoRa) */
int nuts_core_bridge_pop(uint8_t *out_buf, size_t max_len);
int nuts_core_bridge_inject(const char *room_name, const char *sender,
                            const char *text, int is_emote);
int nuts_core_bridge_notice(int client_id, const char *text);
int nuts_core_bridge_smail(const char *sender, const char *target_user, const char *text);

#endif /* NUTS333_H */
