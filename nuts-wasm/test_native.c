#include "nuts333.h"
#include "nuts_vfs.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

static void pop_all(int client_id, char *out, size_t cap) {
    size_t pos = 0;
    out[0] = '\0';
    for (;;) {
        uint8_t chunk[256];
        int n = nuts_core_tx_pop(client_id, chunk, sizeof(chunk));
        if (n <= 0) break;
        size_t copy = (size_t)n;
        if (pos + copy >= cap) copy = cap - pos - 1;
        memcpy(out + pos, chunk, copy);
        pos += copy;
        out[pos] = '\0';
    }
}

int main(void) {
    nuts_vfs_reset();
    assert(nuts_core_init() == 1);
    assert(nuts_core_tick(1700000000u) == 1);

    /* Web user login */
    assert(nuts_core_connect(1, "web-crt", 0) == 1);
    char buf[8192];
    pop_all(1, buf, sizeof(buf));
    assert(strstr(buf, "Um mundo para descobrir") != NULL);
    assert(strstr(buf, "Give me a name:") != NULL);

    const char *u1 = "celso\n";
    assert(nuts_core_rx(1, (const uint8_t *)u1, strlen(u1)) > 0);
    pop_all(1, buf, sizeof(buf));
    assert(strstr(buf, "Choose a password") != NULL);

    const char *p1 = "aveiro95\n";
    assert(nuts_core_rx(1, (const uint8_t *)p1, strlen(p1)) > 0);
    pop_all(1, buf, sizeof(buf));
    assert(strstr(buf, "Backbone RCCN") != NULL);

    /* Hardware-authenticated LoRa node */
    assert(nuts_core_connect(2, "meshcore-gw", 1) == 1);
    assert(nuts_core_auth_ecc(2, "0123456789abcdef", "CT1IST", -96, 7, 1) == 1);
    pop_all(2, buf, sizeof(buf));
    assert(strstr(buf, "NUTS 3.3.3 OK CT1IST [radio]") != NULL);
    assert(strstr(buf, "~OL") == NULL);
    assert(strstr(buf, "~FR") == NULL);

    /* Verify every radio line is <= 160 bytes */
    char *line = buf;
    while (line && *line) {
        char *nl = strchr(line, '\n');
        size_t len = nl ? (size_t)(nl - line) + 1 : strlen(line);
        assert(len <= 160);
        line = nl ? nl + 1 : NULL;
    }

    /* Examine hardware user */
    const char *ex = ".examine CT1IST\n";
    assert(nuts_core_rx(1, (const uint8_t *)ex, strlen(ex)) > 0);
    pop_all(1, buf, sizeof(buf));
    assert(strstr(buf, ".pubkey_fp:") != NULL);
    assert(strstr(buf, "0123456789abcdef") != NULL);
    assert(strstr(buf, "-96 dBm") != NULL);
    assert(strstr(buf, "7 dB") != NULL);

    /* Store-and-forward smail */
    assert(nuts_core_disconnect(2) == 1);
    const char *sm = ".smail CT1IST Bem-vindo a Alameda IST via 868MHz LoRa!\n";
    assert(nuts_core_rx(1, (const uint8_t *)sm, strlen(sm)) > 0);
    pop_all(1, buf, sizeof(buf));
    assert(strstr(buf, ".smail queued for CT1IST") != NULL);

    assert(nuts_core_connect(3, "meshcore-gw", 1) == 1);
    assert(nuts_core_auth_ecc(3, "0123456789abcdef", "CT1IST", -91, 9, 1) == 1);
    pop_all(3, buf, sizeof(buf));
    assert(strstr(buf, "[SMAIL from celso]") != NULL);

    assert(nuts_vfs_dirty_count() > 0);
    printf("test_native PASSED (dirty VFS files: %d)\n", nuts_vfs_dirty_count());
    return 0;
}
