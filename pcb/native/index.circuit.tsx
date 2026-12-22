import parts from './parts.json'
import geom from './geometry.json'
import legend from './legend.json'
import line from './line.json'
import metal from './routes.json'
import {usb} from './usb-land'
import {trim} from './profile'
const trim16=trim(geom.outline,geom.center)
const point=([x,y])=>({x,y})
// Preserve the qualified controller plane. The added laminate is mechanical margin.
const cx=geom.center, L=-8.225+.525,R=5.275-.525
const plane=[[L,-76.9],...[cx-2.89,cx+2.89].flatMap(x=>[[x-.66,-76.9],[x-.66,-70.55],[x+.66,-70.55],[x+.66,-76.9]]),[R,-76.9],[R,-49],[L,-49]]
function Package({c,i}) {
 const bare=!c.code, rear=c.ref==='TP3'
 const fp=<footprint>{c.pads.map(p=><smtpad key={p.n} pcbX={p.x} pcbY={p.y} portHints={[`pin${c.ref==='S1'?[1,3,2,4][p.n-1]:p.n}`]} shape="rect" width={p.w??p.width} height={p.h??p.height} noSolderPaste={bare}/>)}</footprint>
 const a={name:c.ref,manufacturerPartNumber:c.mpn??undefined,supplierPartNumbers:bare?undefined:{jlcpcb:[c.code]},pcbX:c.xy[0],pcbY:c.xy[1],pcbRotation:c.rot,layer:rear?'bottom':'top',schX:i%5*20,schY:-Math.floor(i/5)*20,doNotPlace:bare,footprint:fp}
 const labels=Object.fromEntries(c.pads.map(p=>[`pin${p.n}`,c.contacts?.[p.n-1]?.replace('/','_')??`P${p.n}`]))
 if(c.ref==='J1')return <chip {...a} footprint={usb(c)} pinLabels={labels}><footprint insertionDirection="from_y_neg"/></chip>
 if(c.ref[0]==='C')return <capacitor {...a} capacitance={c.value}/>
 if(c.ref[0]==='R')return <resistor {...a} resistance={c.value}/>
 if(c.ref==='S1')return <pushbutton {...a}/>
 return <chip {...a} pinLabels={labels}/>
}
function copper(){const traces=[]
 for(const [n,paths] of Object.entries(metal.wires)){
  const groups=[]; for(const l of [0,1]){const layer=paths.filter(r=>r[0]===l),anchor=parts.find(c=>c.ref===(l?'TP3':'D1'))
   for(const thickness of new Set(layer.map(r=>r[1])))groups.push({thickness,pcbPathRelativeTo:`.${anchor.ref} > .pin1`,pcbPaths:layer.filter(r=>r[1]===thickness).map(([,w,pts])=>pts.map(([x,y])=>({x:x-anchor.xy[0],y:y-anchor.xy[1]})))})}
  const pins=parts.flatMap(c=>Object.entries(c.pins).filter(([,v])=>v===n).map(([k])=>`.${c.ref} > .pin${c.ref==='S1'?[1,3,2,4][Number(k)-1]:k}`));if(groups.length>pins.length)throw Error(n)
  pins.forEach((from,i)=>traces.push(<trace key={from} from={from} to={`net.${n}`} {...groups[i]}/>))
 }return traces}
export default ()=><board outline={trim16.outline.map(point)} layers={2} thickness={1.6} routeRemaining={false} solderMaskColor="green" silkscreenColor="white" minTraceWidth={.18} minPadEdgeToPadEdgeClearance={.15} minTraceToPadEdgeClearance={.15} minBoardEdgeClearance={.2}>
 {geom.keepouts.map(({bounds:[a,b,c,d],layers},i)=><keepout key={i} shape="rect" width={c-a} height={d-b} pcbX={(a+c)/2} pcbY={(b+d)/2} layers={layers}/>)}
 {geom.slots.map(([x,y])=><hole key={`${x}:${y}`} pcbX={x} pcbY={y} shape="pill" width={1.8} height={3.6}/>)}
 {parts.map((c,i)=><Package c={c} i={i} key={c.ref}/>)}{copper()}
 {metal.vias.map(([n,x,y],i)=><via key={i} pcbX={x} pcbY={y} connectsTo={`net.${n}`} tented holeDiameter={.3} outerDiameter={.6}/>)}
 <copperpour outline={plane.map(point)} layer="bottom" connectsTo="net.GND" coveredWithSolderMask useThermalReliefs={false} clearance={.24}/>
 {legend.objects.filter(o=>o.text!=='USB-DATA-126').flatMap(o=>o.glyphs.flatMap(g=>g.paths.map(p=><silkscreenpath layer={o.layer} strokeWidth={o.width} route={p.map(point)}/>)))}
 {line.paths.map(p=><silkscreenpath layer="top" strokeWidth={line.width} route={p.map(point)}/>)}
</board>
