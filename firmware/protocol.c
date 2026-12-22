#include "protocol.h"
#include <string.h>

XM uint8_t frame[12];
static XM uint8_t slots[12];
static XM char line[40];
static uint8_t used, discard, cr, green, red;
uint8_t dirty;

static void render(void) {
    uint8_t i;
    memset(frame,0,sizeof(frame));
    for(i=0;i<12;i++) {
        uint8_t channel;
        switch(slots[i]) {
        case 1: channel=2; break;       /* bottom blue */
        case 2: channel=4; break;       /* middle green */
        case 3: case 4: channel=9; break; /* top red */
        default: continue;
        }
        frame[channel] = frame[channel] ? frame[channel]+2 : 16;
    }
    if(green) frame[4]=63;
    if(red) frame[9]=63;
    dirty=1;
}
void clear_state(void) {
    memset(slots,0,sizeof(slots));
    used=discard=cr=green=red=0;
    render();
}
void tick(void) {
    uint8_t changed=0;
    if(red && !--red) changed=1;
    if(green && !--green) changed=1;
    if(changed) render();
}
static uint8_t nibble(char c) {
    if(c>='0' && c<='9') return c-'0';
    if(c>='A' && c<='F') return c-'A'+10;
    if(c>='a' && c<='f') return c-'a'+10;
    return 255;
}
void break_stream(uint8_t pending, uint8_t ends_line) {
    discard=pending ? !ends_line : (used || discard || cr);
    used=cr=0;
}
/* Only accept ASCII digits. Reject before a 16-bit multiply can wrap. */
static uint16_t decimal(uint8_t *pos) {
    uint16_t v=0;
    char c;
    while((c=line[*pos])>='0' && c<='9') {
        if(v>500) return 0;
        v=v*10+(c-'0');
        ++*pos;
    }
    return v;
}
static void command(void) {
    char XM *p=line;
    uint8_t i,n,s=0,row;
    if(!strcmp(line,"CLEAR") || !strcmp(line,"IDLE")) {sound_stop(); clear_state(); return;}
    if(!strcmp(line,"PULSE RED")) {red=40; render(); sound_pulse(1); return;}
    if(!strcmp(line,"PULSE GREEN")) {green=40; render(); sound_pulse(0); return;}
    if(!strcmp(line,"SOUND ON")) {sound_mode(1); return;}
    if(!strcmp(line,"SOUND OFF")) {sound_mode(0); return;}
    if(!strcmp(line,"TONE STOP")) {sound_stop(); return;}
    if(!strncmp(line,"TONE ",5)) {
        uint16_t hz,ms;
        i=5; hz=decimal(&i);
        if(hz<400 || hz>5000 || line[i++]!=' ') return;
        ms=decimal(&i);
        if(ms>=10 && ms<=1000 && !line[i]) sound_play(hz,ms);
        return;
    }
    if(!strncmp(line,"PIX ",4)) {
        uint8_t rgbw[4];
        if(used!=14 || p[4]<'1' || p[4]>'3' || p[5]!=' ') return;
        n=(p[4]-'1')*4;
        for(i=0;i<4;i++) {
            uint8_t a=nibble(p[6+i*2]), b=nibble(p[7+i*2]);
            if(a>15 || b>15) return;
            rgbw[i]=((a<<4)|b)>>2;
        }
        green=red=0;
        frame[n]=rgbw[1]; frame[n+1]=rgbw[0]; frame[n+2]=rgbw[2]; frame[n+3]=rgbw[3];
        dirty=1; return;
    }
    if(!strncmp(p,"ROW T",5)) {row=1; p+=5;}
    else if(!strncmp(p,"DROP T",6)) {row=0; p+=6;}
    else return;
    if(*p<'1' || *p>'9') return;
    n=*p++-'0';
    if(*p>='0' && *p<='9') n=n*10+(*p++-'0');
    if(n>12) return;
    if(row) {
        if(*p++!=' ') return;
        if(!strcmp(p,"RUN")) s=1;
        else if(!strcmp(p,"DONE")) s=2;
        else if(!strcmp(p,"ATTN")) s=3;
        else if(!strcmp(p,"ERR")) s=4;
        else return;
    } else if(*p) return;
    slots[n-1]=s; render();
}
void feed(uint8_t c) {
    if(c=='\n') {
        if(!discard) { line[used]=0; command(); }
        used=discard=cr=0;
    } else if(discard || cr || c<32 || c>126 || used==sizeof(line)-1) {
        if(c=='\r' && !discard && !cr) cr=1;
        else discard=1;
    } else line[used++]=c;
}
