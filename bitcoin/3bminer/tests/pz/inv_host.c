// the safegcd inverse alone (pz_field.c's fe_inv_var, without the addition-chain check behind it): hex in, hex out
#include "pz_field.c"
#include <stdio.h>
int main(void) {
    char hx[80];
    while (scanf("%79s", hx) == 1) {
        fe_t a, r; uint8_t b[32];
        for (int i = 0; i < 32; i++) sscanf(hx + 2 * i, "%2hhx", &b[i]);
        fe_set_be(&a, b); fe_inv_var(&r, &a); fe_get_be(b, &r);
        for (int i = 0; i < 32; i++) printf("%02x", b[i]);
        putchar('\n');
    }
    return 0;
}
