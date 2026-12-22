from pathlib import Path
from zipfile import ZipFile
from io import BytesIO
from hashlib import sha256
from math import dist
import json

def digest(b): return sha256(b).hexdigest()
def archive(p, pin):
    raw=p.read_bytes(); assert digest(raw)==pin
    print(pin,p)
    z=ZipFile(BytesIO(raw)); assert not z.testzip() and len(z.namelist())==len(set(z.namelist()))
    return z
old=archive(next(Path('../sound-16-rounded').glob('USB*.zip')),'d24164b78a88beae22c3956eac153fed5b6503cdc77fb7a798c821ad3ceeb016')
new=archive(next(Path('../sound-16-inline-credit').glob('USB*.zip')),'f338388bd74359965378ce212a430cafaa88eded1f2fe4bf3eb2314c476ce3c0')
for n in ['factory/BOM.csv','factory/CPL.csv','parts.json']:
    b=old.read(n); assert b==new.read(n)==(Path('../sound-16-inline-credit')/n).read_bytes(); print(digest(b),n)
n='factory/Gerbers-and-drills.zip'; assert new.read(n)==(Path('../sound-16-inline-credit')/n).read_bytes(); print(digest(new.read(n)),n)
a,b=(ZipFile(BytesIO(z.read(n))) for z in (old,new)); assert set(a.namelist())==set(b.namelist()) and len(b.namelist())==len(set(b.namelist()))==11 and not b.testzip()
for n in ['F_Cu.gbr','B_Cu.gbr','drill-L1-L2.drl','drill_npth.drl']:
    assert a.read(n)==b.read(n); print(digest(b.read(n)),n)
for n in ['circuit.json','routes.json','parts.json']+[n for n in old.namelist() if n.startswith('firmware/')]:
    assert old.read(n)==(Path('../sound-16-rounded-review/frozen')/n).read_bytes()==(Path('../sound-16-rounded')/n).read_bytes()
for p in json.loads(old.read('parts.json')): print(p['ref'],p['pins'])
wire=json.loads(old.read('routes.json'))['wires']; peak=3*(3*8+16.5+.29); print('typ pixel peak/average mA',peak,3*((3*8+16.5)*63/255+.29))
# Upper estimate for the listed tracks: charge every branch with full pixel peak.
squares=0
for net in ('VPIX','GND'):
    for width in sorted({w for _,w,_ in wire[net]}):
        length=sum(dist(a,b) for _,w,pts in wire[net] if w==width for a,b in zip(pts,pts[1:])); print(net,width,'mm width, mm summed length',length); squares+=length/width
for um in (18,35):
    ohms=.01724*squares/um; print(um,'um; track model ohms, mV, mW',ohms,peak*ohms,peak**2*ohms/1000)
print('R5 high, R7+R9 source, R7 sink mA',5500/(680*.99),2*5500/(1500*.99),5500/(1500*.99)); print('5.25V modeled subtotal mA',peak+11+5250/(680*.99)+5250/(10000*.99)+2*5250/(1500*.99))
soft=archive(Path('../sound-integration/tower-sound-software.zip'),'99c70fcdca70572ce54be9886e5990d78a3f5a87982793c263b2d65e95915384'); desk=Path.home()/'projects/agent-tower-light'
for line in soft.read('SHA256SUMS').decode().splitlines():
    h,n=line.split('  '); raw=soft.read(n); assert digest(raw)==h
    if n.startswith('host/'):
        work=(desk/n[5:]).read_bytes(); print('host',n[5:],digest(work),'matches archive',work==raw)
    if n.startswith('sound-firmware/'): assert raw==(Path('..')/n).read_bytes()
