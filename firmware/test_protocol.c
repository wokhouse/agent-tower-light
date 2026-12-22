#include "protocol.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
static void bytes(const char *s) {while(*s) feed(*s++);}
static void black(void) {for(unsigned i=0;i<12;i++) assert(!frame[i]);}
int main(void) {
 const char *trace="CLEAR\nCT 380\nROW T1 ERR\nROW T2 RUN\nROW T12 DONE\nPULSE GREEN\n";
 for(unsigned split=0;split<=strlen(trace);split++) {
    clear_state();
    for(unsigned i=0;i<split;i++) feed(trace[i]);
    bytes(trace+split);
    assert(frame[2]==16 && frame[4]==63 && frame[9]==16);
    for(int i=0;i<40;i++) tick();
    assert(frame[4]==16);
    bytes("ROW T2 ATTN\nDROP T1\r\n"); assert(!frame[2] && frame[9]==16);
    bytes("DROP T12\nPULSE RED\n"); assert(!frame[4] && frame[9]==63);
    bytes("IDLE\n"); black();
 }
 bytes("ROW T1 R"); black(); clear_state(); bytes("UN\n"); black();
 bytes("ROW T0 RUN\nROW T13 RUN\nROW T01 RUN\nROW T1 DONE extra\nROW T1 ERR\rX\n"); black();
 bytes("ROW T1 RUN"); feed(0); feed('\n'); black();
 for(int i=0;i<100000;i++) feed('A');
 bytes("ROW T1 RUN\n"); black();
 bytes("PIX 1 FC800410\nPIX 2 000000FF\nPIX 3 FF000000\n");
 assert(frame[0]==32 && frame[1]==63 && frame[2]==1 && frame[3]==4 && frame[7]==63 && frame[9]==63);
 bytes("PIX 1 0000000Z\nPIX 0 00000000\nPIX 1 000000000\n"); assert(frame[1]==63);
 bytes("PULSE GREEN\nCLEAR\n"); black(); for(int i=0;i<80;i++) tick(); black();
 bytes("PAIR\nSCAN\nALERT 0 254 1000\nLVL 254\nWHITE\nHELP\n"); black();
 puts("Shared parser: fragmentation, slot replay, pulse expiry, overflow, RGBW, clear and session reset passed");
}
