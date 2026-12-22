"""Package the built paths with the exact parent films. Check the read-back geometry."""
from lettering import *
from zipfile import ZipFile
from copy import copy
import re,sys
parent=P('../sound-16-inline-credit'); sys.path.insert(0,str(parent.resolve()))
from film import artwork,primitives,union,Polygon,box,Point,LineString,drills
from render import render
from shapely.affinity import translate,rotate
from shapely import set_precision
load=lambda p:json.loads(P(p).read_bytes()); f='F_SilkScreen.gbr'; pack='factory/Gerbers-and-drills.zip'
assert hashlib.sha256((parent/pack).read_bytes()).hexdigest()=='e5b9a0544e076edb23a5d4a21a7734ebd6594215e11f16cf96fc4f9847d58b8a'
old=ZipFile(parent/pack); cad=ZipFile('native/dist/index/export.zip'); boarddata=load('native/dist/index/circuit.json');assert not any(o['type'].endswith('_error') for o in boarddata)
route=lambda o:[[round(v['x'],6),round(v['y'],6)] for v in o['route']]; routes=[o for o in boarddata if o['type']=='pcb_silkscreen_path' and o['stroke_width']==width and o['layer']=='top'];assert [route(o) for o in routes[-len(paths):]]==paths
stroke=lambda p:LineString(p).buffer(width/2,quad_segs=128); groups=[union([stroke(p) for p in g]) for g in glyphs if g]; expected=union(groups); minspace=min(a.distance(b) for i,a in enumerate(groups) for b in groups[i+1:]);assert minspace>=.15 and all(g.area>0 for g in groups)
vent=box(-9.475,-25.1,-6.6,-12.9);prior=artwork(old,f);parentfield=box(-9.3,-42,-7,17); oldline=prior.intersection(parentfield);marks=prior.difference(parentfield);assert abs(oldline.intersection(vent).area-5.292)<.001
# Exclude only the old lettering regions. Check inherited service strokes against their actual film.
oldfilm=old.read(f); prefix,sep,_=oldfilm.partition(b'%LPD*%\nG36*');assert sep and b'G36*' not in prefix
class Service:
 def read(self,n):return prefix+b'M02*\n'
service=artwork(Service(),f);assert service.equals(marks);markcount=len(primitives(Service(),f));assert markcount>0
full=artwork(cad,f);diff=full.symmetric_difference(service.union(expected)).area;assert diff<1e-8,diff
# Keep original service commands and original aperture declarations; append verified native paths.
rows=['%LPD*%','D11*'];assert b'%ADD11C,0.180000*%' in prefix
for o in routes[-len(paths):]:
 for i,(x,y) in enumerate(route(o)):rows.append(f'X{round(1e6*x)}Y{round(1e6*y)}D{1 if i else 2:02}*')
front=prefix+('\n'.join(rows)+'\nM02*\n').encode();P(f).write_bytes(front)
with ZipFile(pack,'w') as z:
 for n in old.infolist():z.writestr(copy(n),front if n.filename==f else old.read(n))
for n in ('CPL.csv','BOM.csv'):copyfile(parent/'factory'/n,P('factory')/n);assert (P('factory')/n).read_bytes()==(parent/'factory'/n).read_bytes()
z=ZipFile(pack);assert sorted(P('factory').iterdir())==sorted(P('factory')/n for n in ['Gerbers-and-drills.zip','BOM.csv','CPL.csv']);assert z.testzip() is None and z.namelist()==old.namelist() and len(set(z.namelist()))==11 and [n for n in z.namelist() if z.read(n)!=old.read(n)]==[f]
assert z.read(f)==P(f).read_bytes();layers={n:artwork(z,n) for n in (f,'F_Cu.gbr','F_Paste.gbr','F_Mask.gbr')};final=layers[f];assert final.symmetric_difference(full).area<1e-8
ink=final.difference(service);assert ink.symmetric_difference(expected).area<1e-9 and final.difference(expected).symmetric_difference(service).area<1e-9
band=box(*ink.bounds);board=Polygon([(s.x1,s.y1) for s in primitives(z,'Edge_Cuts.gbr')]);holes=union([h for n,k in [('drill_npth.drl','NonPlated'),('drill-L1-L2.drl','Plated')] for *_,h in drills(z,n,k)]);bodies={};probes=[]
for c in load(parent/'parts.json'):
 r=c['ref'];xf=lambda g:translate(rotate(g,c['rot'],origin=(0,0)),*c['xy'])
 if not c['code']:
  for p in c['pads']:
   if r!='TP3':probes.append(xf(translate(box(-p['w']/2,-p['h']/2,p['w']/2,p['h']/2),p['x'],p['y'])))
  continue
 w,h={'S1':(3,2),'J1':(8.94,7.555),'U1':(10,3.9),'U2':(2.9,1.6),'Q1':(1.3,2.9),'BZ1':(12.2,12.2)}.get(r,(5,4.95) if r.startswith('D') else (1.7,.95));bodies[r]=xf(box(-w/2,0 if r=='J1' else -h/2,w/2,h if r=='J1' else h/2))
via=load(parent/'vias.json');obstacles={'parts':union(list(bodies.values())),'buzzer':bodies['BZ1'],'outlet':vent,'drills':holes,'edge':board.boundary,'strap bow':union([box(-10,y-2.8,7,y+2.8) for y in (-44.75,51.8)]),'pads (front mask)':layers['F_Mask.gbr'],'paste':layers['F_Paste.gbr'],'front probes':union(probes),'service marks':marks};gap=lambda g:{**{k:g.distance(v) for k,v in obstacles.items()},'via rim':min(g.distance(Point(v['x'],v['y']))-v['outer_diameter']/2 for v in via)}
words=union([box(*union([stroke(p) for g in glyphs[m.start():m.end()] for p in g]).bounds) for m in re.finditer(r'\S+',text)])
assert board.contains(band);gaps=gap(ink);fields=gap(words);assert min(fields.values())>=.19999 and fields['outlet']>=.49999,(fields,gaps)
# At the old horizontal datum, the projected outlet and body block every upper-half baseline.
wall=vent.union(bodies['BZ1']);assert wall.covers(box(-9.475,-25.1,-1.475,-12.9));oldanchor=translate(ink,yoff=-41.95-ink.bounds[1]);assert oldanchor.intersection(wall).area>0
stats=dict(text=text,baseline=base,pitch=pitch,ink_bounds=ink.bounds,old_bounds=oldline.bounds,old_overlap=oldline.intersection(vent).area,new_overlap=ink.intersection(vent).area,left_offset_change=ink.bounds[1]-oldline.bounds[1],anchor_trial_overlap=oldanchor.intersection(wall).area,character_gap=minspace,gaps=gaps,band_gaps=fields,front_service_segments=markcount,reference_objects=len(reference),closest_part=min((ink.distance(g),r) for r,g in bodies.items()),hyphen_length=stroke(glyphs[text.index('-')][0]).bounds)
# Some font strokes meet at designed joints. Test closed counters, separate dots and entire hyphens.
from shapely import maximum_inscribed_circle
counter_diameters=[]
for ch,g in zip((c for c in text if c!=' '),groups):
 for poly in getattr(g,'geoms',[g]):
  for ring in poly.interiors:counter_diameters.append((2*maximum_inscribed_circle(Polygon(ring),tolerance=.0001).length,ch))
assert min(counter_diameters)[0]>=.15,min(counter_diameters)
for i,ch in enumerate(text):
 if ch=='i':assert stroke(glyphs[i][0]).distance(stroke(glyphs[i][2]))>=.15
 if ch=='-':assert abs(LineString(glyphs[i][0]).length-4*step)<1e-9
stats['smallest_counter_diameter_mm_and_char']=min(counter_diameters)
for n in old.namelist():
 if n in (f,'Edge_Cuts.gbr'):continue
 if n.endswith('.gbr'):assert artwork(z,n).symmetric_difference(artwork(cad,n)).area<1e-8,n
 else:assert re.sub(rb'\d{4}-\d\d-\d\dT[\d:.]+Z',b'DATE',z.read(n))==re.sub(rb'\d{4}-\d\d-\d\dT[\d:.]+Z',b'DATE',cad.read(n)),n
assert board.equals(Polygon([(s.x1,s.y1) for s in primitives(cad,'Edge_Cuts.gbr')]))
P('measurements.json').write_text(json.dumps(stats,indent=2)+'\n');print(json.dumps(stats,indent=2),flush=True);render(board,holes,layers,bodies)
