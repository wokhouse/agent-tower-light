"""Generate case-sensitive centerlines. Native +Y reads right. Dimensions in mm."""
import ast, json, hashlib
from pathlib import Path as P
from shutil import copyfile
text='github.com/wokhouse/agent-tower-light  Jade Fung 2026'
source=P('../align-silk/lettering.py'); legend=P('../sound-16-rounded/legend.json')
assert hashlib.sha256(source.read_bytes()).hexdigest()=='d1b487ba8946bac044bf41612e8d502e78c674cf60c534e993d4a5f89b603c1b'
assert hashlib.sha256(legend.read_bytes()).hexdigest()=='545342d413cb6e4b884dc4c4cc3fb7ced5e3e4854dba91723d1f32b5020aca29'
# Load the original definitions, not its file writer or its old station placement.
mod=ast.parse(source.read_text()); mod.body=[n for n in mod.body if isinstance(n,(ast.Assign,ast.FunctionDef))]; ns={};exec(compile(mod,str(source),'exec'),ns)
font=ns['font'].copy(); reference=json.loads(legend.read_bytes())['objects']; seen=set()
for o in reference:
 ns['text'](o['text'],*o['center'],o['station'],o['layer'],1.4 if o['station']=='board' else 1)
 for a,b in zip(ns['objs'][-1]['glyphs'],o['glyphs'],strict=True):
  # Station translation can change. Compare relative vertices instead.
  def relative(g):
   x,y=g['paths'][0][0];return [[(round(X-x,5),round(Y-y,5)) for X,Y in path] for path in g['paths']]
  assert a['char']==b['char'] and relative(a)==relative(b),(o['station'],a['char'])
  seen.add(a['char'])
assert {'J','2','6','-'}<=seen
# New glyphs share the grid. A negative vertical coordinate is a descender.
extensions={'0':font['O'],'F':'00 06 46/03 33','g':'44 4-1 3-2 1-2 0-1/43 34 14 03 01 10 30 41','i':'14 24 20/10 30/26 26','t':'26 21 30 40/04 44','h':'06 00/03 14 34 43 40','u':'04 01 10 30 41 44/41 40','b':'06 00/03 14 34 43 41 30 10 01','.':'20 20','c':'43 34 14 03 01 10 30 41','o':'10 01 03 14 34 43 41 30 10','m':'00 04 13 22 20/22 33 44 40','/':'00 46','w':'04 00 22 40 44','k':'06 00/44 02/12 40','s':'44 14 03 12 32 41 30 00','e':'02 42 43 34 14 03 01 10 40','a':'04 34 43 40/42 12 01 10 30 41','n':'00 04/03 14 34 43 40','r':'00 04/02 24 44','l':'16 26 21 30 40','d':'46 40/43 34 14 03 01 10 30 41'}
assert not set(extensions)&set(font);font.update(extensions)
step=.19; pitch=1.10; base=-7.75; first=-12.31; width=.18

def glyph(i,ch):
 return [[[round(base-step*int(v[1:]),6),round(first+i*pitch+step*int(v[0]),6)] for v in p.split()] for p in font[ch].split('/')]
glyphs=[glyph(i,ch) if ch!=' ' else [] for i,ch in enumerate(text)]
paths=[p for g in glyphs for p in g]
if __name__=='__main__':
 copyfile(legend,'native/legend.json');P('native/line.json').write_text(json.dumps(dict(text=text,width=width,paths=paths))+'\n');print(len(paths),'paths')
