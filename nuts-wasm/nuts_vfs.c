#include "nuts_vfs.h"

#include <stdlib.h>
#include <string.h>

static nuts_vfs_entry_t g_files[NUTS_VFS_MAX_FILES];
static int g_vfs_initialized = 0;

static void ensure_init(void) {
    if (!g_vfs_initialized) {
        memset(g_files, 0, sizeof(g_files));
        g_vfs_initialized = 1;
    }
}

static int find_entry(const char *path) {
    ensure_init();
    if (!path || path[0] == '\0') return -1;
    for (int i = 0; i < NUTS_VFS_MAX_FILES; i++) {
        if (g_files[i].used && strcmp(g_files[i].path, path) == 0) {
            return i;
        }
    }
    return -1;
}

static int alloc_entry(const char *path) {
    ensure_init();
    if (!path || path[0] == '\0' || strlen(path) >= NUTS_VFS_MAX_PATH) return -1;
    int idx = find_entry(path);
    if (idx >= 0) return idx;
    for (int i = 0; i < NUTS_VFS_MAX_FILES; i++) {
        if (!g_files[i].used) {
            memset(&g_files[i], 0, sizeof(g_files[i]));
            g_files[i].used = 1;
            strncpy(g_files[i].path, path, NUTS_VFS_MAX_PATH - 1);
            g_files[i].path[NUTS_VFS_MAX_PATH - 1] = '\0';
            return i;
        }
    }
    return -1;
}

void nuts_vfs_reset(void) {
    if (g_vfs_initialized) {
        for (int i = 0; i < NUTS_VFS_MAX_FILES; i++) {
            if (g_files[i].data) {
                free(g_files[i].data);
                g_files[i].data = NULL;
            }
        }
    }
    memset(g_files, 0, sizeof(g_files));
    g_vfs_initialized = 1;
}

int nuts_vfs_exists(const char *path) {
    int idx = find_entry(path);
    return (idx >= 0 && !g_files[idx].deleted) ? 1 : 0;
}

int nuts_vfs_read(const char *path, char *out_buf, size_t max_len) {
    if (!out_buf || max_len == 0) return -1;
    int idx = find_entry(path);
    if (idx < 0 || g_files[idx].deleted) {
        out_buf[0] = '\0';
        return -1;
    }
    size_t copy_len = g_files[idx].len;
    if (copy_len >= max_len) copy_len = max_len - 1;
    if (copy_len > 0 && g_files[idx].data) {
        memcpy(out_buf, g_files[idx].data, copy_len);
    }
    out_buf[copy_len] = '\0';
    return (int)copy_len;
}

static int write_internal(const char *path, const uint8_t *data, size_t len, int mark_dirty) {
    int idx = alloc_entry(path);
    if (idx < 0) return 0;

    nuts_vfs_entry_t *e = &g_files[idx];
    if (len > e->cap) {
        size_t new_cap = len < 256 ? 256 : len + 128;
        uint8_t *buf = (uint8_t *)realloc(e->data, new_cap);
        if (!buf) return 0;
        e->data = buf;
        e->cap = new_cap;
    }
    if (len > 0 && data) {
        memcpy(e->data, data, len);
    }
    e->len = len;
    e->deleted = 0;
    if (mark_dirty) e->dirty = 1;
    return 1;
}

int nuts_vfs_write(const char *path, const uint8_t *data, size_t len) {
    return write_internal(path, data, len, 1);
}

int nuts_vfs_write_str(const char *path, const char *text) {
    if (!text) text = "";
    return write_internal(path, (const uint8_t *)text, strlen(text), 1);
}

int nuts_vfs_append_str(const char *path, const char *text) {
    if (!text || text[0] == '\0') return 1;
    int idx = alloc_entry(path);
    if (idx < 0) return 0;

    nuts_vfs_entry_t *e = &g_files[idx];
    if (e->deleted) {
        e->len = 0;
        e->deleted = 0;
    }
    size_t add_len = strlen(text);
    size_t new_len = e->len + add_len;
    if (new_len > e->cap) {
        size_t new_cap = new_len + 256;
        uint8_t *buf = (uint8_t *)realloc(e->data, new_cap);
        if (!buf) return 0;
        e->data = buf;
        e->cap = new_cap;
    }
    memcpy(e->data + e->len, text, add_len);
    e->len = new_len;
    e->dirty = 1;
    return 1;
}

int nuts_vfs_delete(const char *path) {
    int idx = find_entry(path);
    if (idx < 0) return 0;
    g_files[idx].len = 0;
    g_files[idx].deleted = 1;
    g_files[idx].dirty = 1;
    return 1;
}

int nuts_vfs_import(const char *path, const uint8_t *data, size_t len) {
    return write_internal(path, data, len, 0);
}

static int find_nth_dirty(int index) {
    ensure_init();
    if (index < 0) return -1;
    int seen = 0;
    for (int i = 0; i < NUTS_VFS_MAX_FILES; i++) {
        if (g_files[i].used && g_files[i].dirty) {
            if (seen == index) return i;
            seen++;
        }
    }
    return -1;
}

int nuts_vfs_dirty_count(void) {
    ensure_init();
    int count = 0;
    for (int i = 0; i < NUTS_VFS_MAX_FILES; i++) {
        if (g_files[i].used && g_files[i].dirty) count++;
    }
    return count;
}

const char *nuts_vfs_dirty_path(int index) {
    int slot = find_nth_dirty(index);
    if (slot < 0) return NULL;
    return g_files[slot].path;
}

const uint8_t *nuts_vfs_dirty_data(int index) {
    int slot = find_nth_dirty(index);
    if (slot < 0 || g_files[slot].deleted) return NULL;
    return g_files[slot].data;
}

int nuts_vfs_dirty_size(int index) {
    int slot = find_nth_dirty(index);
    if (slot < 0) return -2;
    if (g_files[slot].deleted) return -1;
    return (int)g_files[slot].len;
}

void nuts_vfs_clear_dirty(void) {
    ensure_init();
    for (int i = 0; i < NUTS_VFS_MAX_FILES; i++) {
        if (g_files[i].used && g_files[i].dirty) {
            g_files[i].dirty = 0;
            if (g_files[i].deleted) {
                free(g_files[i].data);
                memset(&g_files[i], 0, sizeof(g_files[i]));
            }
        }
    }
}
