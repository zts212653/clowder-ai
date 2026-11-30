import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function probeUploadedImage({call, evaluate, expected, evidence, label}) {
  const state = () => evaluate(`(() => {
    const original = ${JSON.stringify(expected.uploadedImageUrl)};
    const images = [...document.images].filter(img => {
      try { return new URL(img.currentSrc || img.src, location.href).pathname.replace(/^\\/api\\/uploads\\//, '/uploads/') === original; }
      catch { return false; }
    });
    const img = images.find(img => img.complete && img.naturalWidth > 0);
    if (!img) return {displayed:false, matchingImages:images.length};
    img.scrollIntoView({block:'center'});
    const r=img.getBoundingClientRect(), x=r.x+r.width/2, y=r.y+r.height/2;
    const hit=document.elementFromPoint(x,y);
    const control=img.closest('button,[role="button"],[data-act]') || img;
    return {displayed:!!r.width && !!r.height && (hit===img || control.contains(hit)),
      naturalWidth:img.naturalWidth,naturalHeight:img.naturalHeight,src:img.currentSrc || img.src,
      x,y,matchingImages:images.length,control:control.outerHTML.slice(0,700)};
  })()`);
  let before;
  for(let i=0;i<60;i++) { before=await state(); if(before?.displayed) break; await delay(250); }
  const result={originalUrl:expected.uploadedImageUrl,before,actualMouseClick:false,previewOpened:false};
  if(before?.displayed) {
    await call('Input.dispatchMouseEvent',{type:'mousePressed',x:before.x,y:before.y,button:'left',clickCount:1});
    await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:before.x,y:before.y,button:'left',clickCount:1});
    result.actualMouseClick=true;
    for(let i=0;i<30;i++) { result.after=await state(); if(result.after.matchingImages>before.matchingImages) {result.previewOpened=true;break;} await delay(250); }
  }
  const shot=await call('Page.captureScreenshot',{format:'png'});
  fs.writeFileSync(path.join(evidence,label+'-uploaded-picture.png'),Buffer.from(shot.data,'base64'));
  fs.writeFileSync(path.join(evidence,label+'-uploaded-picture.json'),JSON.stringify(result,null,2));
  return result;
}
