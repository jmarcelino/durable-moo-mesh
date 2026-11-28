#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

#include "nuts333.h"
#include "nuts_vfs.h"

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define NUTS_EXPORT EMSCRIPTEN_KEEPALIVE
#else
#define NUTS_EXPORT
#endif

NUTS_EXPORT int nuts_init(void) {
    return nuts_core_init();
}

NUTS_EXPORT int nuts_tick(uint32_t now_epoch) {
    return nuts_core_tick(now_epoch);
}

NUTS_EXPORT int nuts_connect(int client_id, const char *remote_label, int is_mesh_radio) {
    return nuts_core_connect(client_id, remote_label, is_mesh_radio);
}

NUTS_EXPORT int nuts_disconnect(int client_id) {
    return nuts_core_disconnect(client_id);
}

NUTS_EXPORT int nuts_rx(int client_id, const uint8_t *data, size_t len) {
    return nuts_core_rx(client_id, data, len);
}

NUTS_EXPORT int nuts_tx_pop(int client_id, uint8_t *out_buf, size_t max_len) {
    return nuts_core_tx_pop(client_id, out_buf, max_len);
}

NUTS_EXPORT int nuts_auth_ecc(int client_id, const char *pubkey_fp, const char *callsign,
                              int rssi, int snr, int hops) {
    return nuts_core_auth_ecc(client_id, pubkey_fp, callsign, rssi, snr, hops);
}

NUTS_EXPORT int nuts_deliver_smail(int client_id) {
    return nuts_core_deliver_smail(client_id);
}

NUTS_EXPORT int nuts_client_is_closed(int client_id) {
    return nuts_core_client_is_closed(client_id);
}

NUTS_EXPORT int nuts_radio_status_json(uint8_t *out_buf, size_t max_len) {
    return nuts_core_radio_status_json(out_buf, max_len);
}

NUTS_EXPORT int nuts_users_json(uint8_t *out_buf, size_t max_len) {
    return nuts_core_users_json(out_buf, max_len);
}

NUTS_EXPORT int nuts_bridge_pop(uint8_t *out_buf, size_t max_len) {
    return nuts_core_bridge_pop(out_buf, max_len);
}

NUTS_EXPORT int nuts_bridge_inject(const char *room_name, const char *sender,
                                   const char *text, int is_emote) {
    return nuts_core_bridge_inject(room_name, sender, text, is_emote);
}

NUTS_EXPORT int nuts_bridge_notice(int client_id, const char *text) {
    return nuts_core_bridge_notice(client_id, text);
}

NUTS_EXPORT int nuts_bridge_smail(const char *sender, const char *target_user, const char *text) {
    return nuts_core_bridge_smail(sender, target_user, text);
}

NUTS_EXPORT void *nuts_alloc(size_t size) {
    return malloc(size == 0 ? 1 : size);
}

NUTS_EXPORT void nuts_free(void *ptr) {
    free(ptr);
}

/* Dirty-tracked VFS persistence exports for Durable Object SQLite */
NUTS_EXPORT void nuts_vfs_clear_all(void) {
    nuts_vfs_reset();
}

NUTS_EXPORT int nuts_vfs_import_file(const char *path, const uint8_t *data, size_t len) {
    return nuts_vfs_import(path, data, len);
}

NUTS_EXPORT int nuts_vfs_get_dirty_count(void) {
    return nuts_vfs_dirty_count();
}

NUTS_EXPORT const char *nuts_vfs_get_dirty_path(int index) {
    return nuts_vfs_dirty_path(index);
}

NUTS_EXPORT const uint8_t *nuts_vfs_get_dirty_data(int index) {
    return nuts_vfs_dirty_data(index);
}

NUTS_EXPORT int nuts_vfs_get_dirty_size(int index) {
    return nuts_vfs_dirty_size(index);
}

NUTS_EXPORT void nuts_vfs_flush_dirty(void) {
    nuts_vfs_clear_dirty();
}
