import { dataToPaperItem } from '../../libraries/thirdparty/cs/paper-vector-offset-client.min.js';

// Scratch Paper owns the reference paint. A fixed offscreen canvas makes the
// capture independent of the demo viewport, selection, CSS and current zoom.
export function makeStrokeMatcher(input, paper, softwareReadback=false) {
  const canvas=document.createElement('canvas');canvas.setAttribute('hidpi','off');canvas.width=canvas.height=512;
  if(softwareReadback)canvas.getContext('2d',{willReadFrequently:true});
  const scope=new paper.PaperScope();scope.setup(canvas);scope.view.autoUpdate=false;
  const source=dataToPaperItem(scope,input.contours??[input],{insert:true});
  const reader=document.createElement('canvas');reader.width=reader.height=512;
  const ctx=reader.getContext('2d',{willReadFrequently:true});ctx.globalCompositeOperation='copy';
  source.strokeColor='black';source.fillColor=null;
  function mask(){
    scope.activate();scope.view.update();
    ctx.drawImage(canvas,0,0);
    const w=canvas.width,h=canvas.height,data=ctx.getImageData(0,0,w,h).data;
    const alpha=new Uint8Array(w*h);
    for(let i=0;i<alpha.length;i++)alpha[i]=data[i*4+3];
    return alpha;
  }
  function capture(paths,width,style,frame){
    scope.activate();
    source.visible=true;source.strokeWidth=width;source.strokeCap=style.cap;source.strokeJoin=style.join;
    source.miterLimit=style.miterLimit;
    const fill=dataToPaperItem(scope,paths,{insert:true,style:{fillColor:'black'}});if(fill)fill.visible=false;
    const bounds=fill?source.strokeBounds.unite(fill.bounds):source.strokeBounds;
    const scale=frame?.scale??Math.min(2.5,496/Math.max(bounds.width,bounds.height,1));
    scope.view.zoom=scale;scope.view.center=frame?
      new scope.Point(frame.origin.x+256/scale,frame.origin.y+256/scale):bounds.center;
    const origin=scope.view.viewToProject(new scope.Point(0,0));
    const alpha=mask();
    source.visible=false;if(fill)fill.visible=true;
    const output=mask();fill?.remove();
    return {alpha,output,width:canvas.width,height:canvas.height,scale,origin:{x:origin.x,y:origin.y}};
  }
  return {capture,dispose:()=>scope.remove()};
}

export function matchesPaint(reference,output,w,h,diagnostics) {
  let painted=0,misses=0;
  for(let i=0;i<reference.length;i++){
    const a=reference[i]>127,b=output[i]>127;
    if(a||b){
      painted++;
      if(i<w||i>=w*(h-1)||i%w===0||i%w===w-1){if(diagnostics)diagnostics.clipped=true;return false;}
    }
    if(a===b)continue;
    const other=a?output:reference;
    let near=false;
    for(let dy=-1;dy<=1&&!near;dy++)for(let dx=-1;dx<=1;dx++)if(other[i+dy*w+dx]>127){near=true;break;}
    if(!near){
      // At a pointed cap one thresholded edge pixel can land on either side
      // of the antialias fringe. Never excuse a distant island or a long seam.
      if(++misses>2)return false;
      const x=i%w,y=Math.floor(i/w);
      for(let dy=-2;dy<=2&&!near;dy++) for(let dx=-2;dx<=2;dx++){
        if(x+dx>=0&&x+dx<w&&y+dy>=0&&y+dy<h&&other[i+dy*w+dx]>127){near=true;break;}
      }
      if(!near)return false;
    }
  }
  if(diagnostics){diagnostics.misses=misses;diagnostics.painted=painted;}
  return painted>0;
}
