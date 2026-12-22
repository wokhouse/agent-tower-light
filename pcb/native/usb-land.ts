// One top paste aperture per numbered land. The four shell legs need no rear stencil.
export function usb(c) {
 const lands=c.pads.flatMap(({n,x,y,w:width,h:height,drill})=>{
  const id=`land${n}`, xy={x,y,port_hints:[`pin${n}`]}
  return [drill?{type:'pcb_plated_hole',pcb_plated_hole_id:id,...xy,shape:'pill',layers:['top','bottom'],outer_width:width,outer_height:height,hole_width:drill[0],hole_height:drill[1]}:{type:'pcb_smtpad',pcb_smtpad_id:id,...xy,width,height,shape:'rect',layer:'top'},
   {type:'pcb_solder_paste',pcb_solder_paste_id:`paste${n}`,pcb_smtpad_id:drill?undefined:id,x,y,width,height,shape:drill?'rotated_pill':'rect',ccw_rotation:0,radius:drill?width/2:undefined,layer:'top'}]
 })
 return lands.concat(c.npth.map(([x,y,hole_diameter],i)=>({type:'pcb_hole',pcb_hole_id:`peg${i}`,x,y,hole_diameter,hole_shape:'circle'})))
}
