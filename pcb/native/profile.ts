// Design coordinates, mm. The original rectangle defines the four datums.
export function trim([[l,b],[r],[,t]]: number[][], cx: number) {
  const radius=2, inset=0.5, width=0.24, facets=16
  const arc=(x:number,y:number,a:number,d:number)=>Array.from({length:facets+1},(_,i)=>{
    const angle=(a+90*i/facets)*Math.PI/180
    return [x+(radius-d)*Math.cos(angle),y+(radius-d)*Math.sin(angle)].map(n=>Number(n.toFixed(6)))
  })
  const corners=(d:number)=>[arc(r-radius,b+radius,-90,d),arc(r-radius,t-radius,0,d),arc(l+radius,t-radius,90,d),arc(l+radius,b+radius,180,d)]
  const [br,tr,tl,bl]=corners(inset), L=l+inset,R=r-inset
  // Both bow envelopes extend 2.8 mm from slot centers. Leave 0.4 mm to stroke axes.
  const low=-44.75, high=51.8, bow=3.2
  const rails=(front:boolean)=>[
    [[cx+4.9,b+inset],...br,[R,low-bow]],
    [[R,low+bow],[R,high-bow]],
    [[R,high+bow],...tr,...tl,[L,high+bow]],
    ...(front ? [[[L,high-bow],[L,-12.5]],[[L,-25.5],[L,low+bow]]] : [[[L,high-bow],[L,low+bow]]]),
    [[L,low-bow],...bl,[cx-4.9,b+inset]]
  ]
  return {outline:corners(0).flat(),width,front:rails(true),back:rails(false)}
}
