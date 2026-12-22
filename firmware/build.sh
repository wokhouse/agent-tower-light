#!/bin/sh
set -eu
cd "$(dirname "$0")"
fw=$PWD
cache=$fw/.tools
export TMPDIR="$fw/build"
mkdir -p "$cache" build
cache=$(cd "$cache" && pwd)
(
 cd "$cache"
 base=https://deb.debian.org/debian/pool/main/s/sdcc
 for file in sdcc_4.2.0+dfsg-1_amd64.deb sdcc-libraries_4.2.0+dfsg-1_all.deb; do
   if ! test -f "$file"; then curl -fLsS --retry 3 "$base/$file" -o "$file.part"; mv "$file.part" "$file"; fi
 done
 printf '%s\n' '2fd13302557c85872d6f8517dee62f4468d53df3b75ad999e30cb158093bef17  sdcc_4.2.0+dfsg-1_amd64.deb' '981d07abbc0a5203af88c915062790f698bca3f322193c23df9c7c68eca8accd  sdcc-libraries_4.2.0+dfsg-1_all.deb' | sha256sum -c -
 for file in sdcc_4.2.0+dfsg-1_amd64.deb sdcc-libraries_4.2.0+dfsg-1_all.deb; do dpkg-deb -x "$file" root; done
 if ! test -f tcc.deb; then
   curl -fLsS --retry 3 'https://deb.debian.org/debian/pool/main/t/tcc/tcc_0.9.27+git20200814.62c30a4a-1_amd64.deb' -o tcc.part
   mv tcc.part tcc.deb
 fi
 printf '%s\n' '86f491f0deafd195ca7bd822aceb184cf8e44b86f79ea81b7a1874bc4e95867a  tcc.deb' | sha256sum -c -
 dpkg-deb -x tcc.deb root
)
export PATH="$cache/root/usr/bin:$PATH"
export SDCC_HOME="$cache/root/usr/share/sdcc"
export TMPDIR="$fw/build"
cd build

for src in ../tower.c ../protocol.c ../usb/usb_cdc.c ../usb/usb_descr.c ../usb/usb_handler.c; do
 sdcc -mmcs51 --model-large --std-sdcc11 -DF_CPU=16000000UL -I../usb -c "$src"
done
sdcc -mmcs51 --model-large --iram-size 256 --xram-loc 0x100 --xram-size 0x300 --code-size 0x3800 tower.rel protocol.rel usb_cdc.rel usb_descr.rel usb_handler.rel -o tower.ihx
packihx tower.ihx > USB-DATA-126-SOUND.hex
tcc -B"$cache/root/usr/lib/x86_64-linux-gnu/tcc" -c ../test_usb.c -o native.o
tcc -B"$cache/root/usr/lib/x86_64-linux-gnu/tcc" -Wall -Werror native.o ../protocol.c ../test_protocol.c -o test_protocol
./test_protocol
tcc -B"$cache/root/usr/lib/x86_64-linux-gnu/tcc" ../protocol.c ../test_sound.c -o test_sound
./test_sound
if test -n "${DESK_ROOT:-}"; then
 tcc -B"$cache/root/usr/lib/x86_64-linux-gnu/tcc" ../protocol.c ../test_sink.c -o test_sink
 python3 -B ../test_desk.py "$DESK_ROOT"
fi
python3 ../check_hex.py USB-DATA-126-SOUND.hex
cp USB-DATA-126-SOUND.hex ../USB-DATA-126-SOUND.hex
sha256sum ../USB-DATA-126-SOUND.hex
