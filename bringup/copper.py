"""Replay only the electrical sections of the frozen rounded audit on the pilot films."""
from pathlib import Path
from io import BytesIO
from zipfile import ZipFile
from hashlib import sha256
import json
raw=Path('../sound-16-rounded-review/audit.py').read_bytes(); assert sha256(raw).hexdigest()=='0699e2c8448dcddbb4a3ca68410009410167f9ce64fcf40eaef3af7227dc07ed'; source=raw.decode().splitlines(True)
def section(i,j): exec(compile(''.join(source[i-1:j]),'rounded-audit', 'exec'),globals())
section(1,10)
a=json.loads(Path('../sound-16-rounded-review/frozen/circuit.json').read_bytes())
new=ZipFile('../sound-16-inline-credit/factory/Gerbers-and-drills.zip'); old=ZipFile('../sound-16-rounded/factory/Gerbers-and-drills.zip')
section(19,40)
pl=holes('drill-L1-L2.drl'); np=holes('drill_npth.drl'); walls=U([g for *_,g in pl+np]); layers={(f,'Cu'):film(new,f+'_Cu.gbr')[0] for f in 'FB'}
select=lambda a,t:[r for r in a if r['type']==t]
section(62,79)
for name in sorted(set(intent.values())): print(name,sorted(k for k,v in intent.items() if v==name))
routes=json.loads(Path('../sound-16-rounded-review/frozen/routes.json').read_text()); flat=[r for group in routes['wires'].values() for r in group]; assert all(cu[i].buffer(.000025).covers(U([tube(p,q,w/2) for p,q in zip(pts,pts[1:])])) for i,w,pts in flat); print('track paths covered',len(flat));print('locator gaps mm',[g.distance(cu[0]) for p,q,d,g in np if p==q])
