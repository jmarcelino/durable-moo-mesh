EMCC ?= emcc
CC ?= cc
EM_CACHE ?= /private/tmp/emcache

CFLAGS = -O2 -std=c11 -Wall -Wextra -Werror
SRCS = nuts333.c nuts_sock.c nuts_vfs.c nuts_wasm.c

EXPORTED_FUNCTIONS = '["_nuts_init","_nuts_tick","_nuts_connect","_nuts_disconnect","_nuts_rx","_nuts_tx_pop","_nuts_auth_ecc","_nuts_deliver_smail","_nuts_client_is_closed","_nuts_radio_status_json","_nuts_users_json","_nuts_bridge_pop","_nuts_bridge_inject","_nuts_bridge_notice","_nuts_bridge_smail","_nuts_alloc","_nuts_free","_nuts_vfs_clear_all","_nuts_vfs_import_file","_nuts_vfs_get_dirty_count","_nuts_vfs_get_dirty_path","_nuts_vfs_get_dirty_data","_nuts_vfs_get_dirty_size","_nuts_vfs_flush_dirty"]'

.PHONY: all wasm test-native clean

all: wasm

wasm: dist/nuts.wasm

dist/nuts.wasm: $(SRCS) nuts333.h nuts_sock.h nuts_vfs.h cyberia_banner.h
	@mkdir -p dist
	EM_CACHE=$(EM_CACHE) $(EMCC) $(CFLAGS) $(SRCS) \
		--no-entry \
		-sSTANDALONE_WASM=1 \
		-sALLOW_MEMORY_GROWTH=1 \
		-sERROR_ON_UNDEFINED_SYMBOLS=1 \
		-sEXPORTED_FUNCTIONS=$(EXPORTED_FUNCTIONS) \
		-o dist/nuts.wasm

test-native: $(SRCS) nuts333.h nuts_sock.h nuts_vfs.h test_native.c
	@mkdir -p dist
	$(CC) $(CFLAGS) $(SRCS) test_native.c -o dist/test_native
	./dist/test_native

clean:
	rm -rf dist
