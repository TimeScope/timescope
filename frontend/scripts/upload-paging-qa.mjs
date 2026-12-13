import { holdFullGraphicsProfile } from "./workspace-qa-helpers.mjs";
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import {withLocalApp} from './local-browser.mjs';
await withLocalApp('upload-paging',async({page,api,out,pass})=>{
 await holdFullGraphicsProfile(page);
 const csv=path.join(out,'one-entity.csv');
 fs.writeFileSync(csv,'entity,timestamp,latitude,longitude\n'+Array.from({length:20000},(_,i)=>
  `one,${new Date(Date.UTC(2026,0,1)+i*1000).toISOString()},${30+Math.floor(i/200)*.01},${-80+(i%200)*.01}`).join('\n'));
 const ticket=await api('import_preview',{path:csv});await api('import_commit',{import_id:ticket.import_id,append:false});
 await api('select',{ids:[]});await api('filter',{filter:{start:null,end:null}});
 const changed=await api('view_set',{mode:'map',fit:true,display:{mode:'points',show_points:true,show_tracks:false,show_trails:false,point_scale:.65,bloom:false,spatial_culling:false}});
 await page.evaluate(async scene=>{const c=window.__chronoscope;await c.restoreScene(scene);await c.refresh();await c.sceneIdle();},changed.scene);
 await page.waitForFunction(()=>window.__chronoscope.view.residentPlaybackActive);
 const picks=await page.evaluate(async()=>{
  const v=window.__chronoscope.view;await v.screenshot();
  const points=v.resident.visiblePoints().sort((a,b)=>a.time-b.time);
  const hits=[];
  for (const i of [500,8191,8192,12000,19900]) {
   const p=points[i],xy=v.projectEvent(p.id);hits.push({index:i,expected:p.id,actual:xy?await v.pickId(xy.x,xy.y):null});
  }
  return {diagnostics:v.resident.diagnostics(),hits};
 });
 assert.equal(picks.diagnostics.pointCount,20000);assert(picks.diagnostics.uploadBatches>=3);assert(picks.diagnostics.largestUploadVertices<=8192);
 for(const hit of picks.hits)assert.deepEqual(hit.actual,{kind:'event',id:hit.expected},JSON.stringify(hit));
 pass('One entity spanning multiple point-upload pages remains exactly GPU-pickable on both sides of page boundaries');
 // The application can resolve a group to an event on the CPU. Also check
 // the raw GPU selection and pixels with every marker time-clipped.
 const coverage=await page.evaluate(async()=>{
  const v=window.__chronoscope.view, r=v.resident;
  const p=r.visiblePoints().sort((a,b)=>a.time-b.time)[8192], xy=v.projectEvent(p.id);
  const sample=async()=>{
   const png=await v.screenshot();
   const pick=await v.scene.pick(xy,1,1);
   return {png,entity:pick?.id?.residentEntity};
  };
  const {start,end}=r;
  const x=Math.floor(xy.x*v.viewer.canvas.width/v.viewer.canvas.clientWidth);
  const y=Math.floor(xy.y*v.viewer.canvas.height/v.viewer.canvas.clientHeight);
  try {
   const visible=await sample();
   r.setWindow(end+1,end+2);
   const clipped=await sample();
   return {x,y,entity:p.entity,visible,clipped};
  } finally { r.setWindow(start,end); }
 });
 assert.equal(coverage.visible.entity,coverage.entity);
 assert.equal(coverage.clipped.entity,undefined);
 const rgb=({png})=>{
  const image=PNG.sync.read(Buffer.from(png.split(',')[1],'base64'));
  const offset=(coverage.y*image.width+coverage.x)*4;
  return [...image.data.subarray(offset,offset+3)];
 };
 assert.notDeepEqual(rgb(coverage.visible),rgb(coverage.clipped));
 pass('A time-clipped marker disappears from both the exported pixels and the GPU selection pass');
 // Cancel at a real page boundary inside the WebView. External polling
 // can miss the interval between the first frame and the next upload batch.
 const canceled = await page.evaluate(async () => {
   const app = window.__chronoscope, view = app.view;
   const old = view.resident, before = view.scene.primitives.length;
   let partial = false;
   const accept = () => {
     const pending = view.pendingResident;
     if (pending?.primitives.some(p => p.ready) && pending.uploads.length > 0) partial = true;
     return !partial;
   };
   const accepted = await view.beginResidentPlayback(
     [...old.byId.values()], [...view.names], app.snapshot.time_bounds, accept, app.snapshot.revision,
   );
   return {
     partial, accepted, before, after: view.scene.primitives.length,
     oldRetained: view.resident === old, pending: !!view.pendingResident,
     ready: view.resident.primitives.every(p => p.ready),
   };
 });
 assert(canceled.partial, "The new pool must have both ready and unsubmitted pages");
 assert.equal(canceled.accepted,false);assert.equal(canceled.before,canceled.after);assert(canceled.oldRetained&&canceled.ready&&!canceled.pending);
 pass('Cancellation after a real GPU page upload releases installed and queued pages while retaining the ready old drawing');
 fs.writeFileSync(path.join(out,'details.json'),JSON.stringify({picks,canceled},null,2));
});
