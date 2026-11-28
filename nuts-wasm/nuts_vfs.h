#ifndef NUTS_VFS_H
#define NUTS_VFS_H

#include <stddef.h>
#include <stdint.h>

#define NUTS_VFS_MAX_FILES 512
#define NUTS_VFS_MAX_PATH  96

typedef struct {
    char path[NUTS_VFS_MAX_PATH];
    uint8_t *data;
    size_t len;
    size_t cap;
    int used;
    int dirty;
    int deleted;
} nuts_vfs_entry_t;

void nuts_vfs_reset(void);
int nuts_vfs_exists(const char *path);
int nuts_vfs_read(const char *path, char *out_buf, size_t max_len);
int nuts_vfs_write(const char *path, const uint8_t *data, size_t len);
int nuts_vfs_write_str(const char *path, const char *text);
int nuts_vfs_append_str(const char *path, const char *text);
int nuts_vfs_delete(const char *path);

/* Host <-> WASM persistence bridge */
int nuts_vfs_import(const char *path, const uint8_t *data, size_t len);
int nuts_vfs_dirty_count(void);
const char *nuts_vfs_dirty_path(int index);
const uint8_t *nuts_vfs_dirty_data(int index);
int nuts_vfs_dirty_size(int index);
void nuts_vfs_clear_dirty(void);

#endif /* NUTS_VFS_H */
