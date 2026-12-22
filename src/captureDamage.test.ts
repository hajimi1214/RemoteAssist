import assert from "node:assert/strict";
import test from "node:test";
import { captureDamage, damageScissor, visibleCaptureCursor } from "./captureDamage.ts";

test("moving, hiding and clipping the pointer invalidates the affected pixels", () => {
  const a = {x: 500, y: 600}, b = {x: 3839, y: 2159};
  assert.deepEqual(captureDamage([], a, b, 3840, 2160), [
    {x: 499, y: 599, width: 14, height: 22}, {x: 3838, y: 2158, width: 2, height: 2},
  ]);
  assert.deepEqual(captureDamage([], b, visibleCaptureCursor(-1, -1, 3840, 2160), 3840, 2160), [
    {x: 3838, y: 2158, width: 2, height: 2},
  ]);
  assert.deepEqual(captureDamage([], a, {...a}, 3840, 2160), []);
});

test("damage covers the original patches even if a stationary cursor overlaps, and scissors use a bottom origin", () => {
  const patch = {x: 5, y: 10, width: 22, height: 30};
  const cursor = {x: 10, y: 10};
  assert.deepEqual(captureDamage([patch], cursor, cursor, 100, 200), [patch]);
  assert.deepEqual(damageScissor(patch, 200), [5, 160, 22, 30]);
});

test("small-cost patches coalesce below the general draw budget", () => {
  const patches = Array.from({ length: 16 }, (_value, index) => ({
    x: index * 4,
    y: 4,
    width: 1,
    height: 1,
  }));
  const before = {x: 12, y: 12};

  const damage=captureDamage(patches, before, {...before}, 100, 100);
  assert.equal(damage.length,1);
  const sourcePixels=patches.reduce((total,patch)=>total+patch.width*patch.height,0);
  const shadedPixels=damage.reduce((total,patch)=>total+patch.width*patch.height,0);
  assert.ok(shadedPixels-sourcePixels<=Math.floor(100*100*0.005));
});

test("damage avoids a second draw when a changed cursor is already inside a dirty patch", () => {
  const patch = {x: 5, y: 10, width: 22, height: 30};
  assert.deepEqual(captureDamage([patch], {x: 10, y: 10}, {x: 10, y: 11}, 100, 200), [
    {x: 5, y: 9, width: 22, height: 31},
  ]);
});

test("damage coalesces edge-adjacent patches without increasing shaded area", () => {
  const patches = captureDamage([
    {x: 20, y: 0, width: 10, height: 12},
    {x: 10, y: 0, width: 10, height: 12},
  ], null, null, 100, 100);
  assert.deepEqual(patches, [{x: 10, y: 0, width: 20, height: 12}]);
});

test("damage merges touching patches when at most four extra pixels avoid a draw call",()=>{
  assert.deepEqual(captureDamage([
    {x:1,y:1,width:2,height:2},
    {x:3,y:2,width:2,height:2},
  ],null,null,100,100),[{x:1,y:1,width:4,height:3}]);
});

test("damage keeps touching patches separate when the bounding box adds more than sixteen pixels",()=>{
  assert.deepEqual(captureDamage([
    {x:1,y:1,width:2,height:2},
    {x:6,y:3,width:2,height:2},
  ],null,null,100,100),[
    {x:1,y:1,width:2,height:2},
    {x:6,y:3,width:2,height:2},
  ]);
});

test("damage bridges a two-column gap when its shaded cost equals one draw header",()=>{
  assert.deepEqual(captureDamage([
    {x:1,y:1,width:2,height:2},
    {x:5,y:1,width:2,height:2},
  ],null,null,100,100),[{x:1,y:1,width:6,height:2}]);
});

test("damage does not bridge gaps whose shaded cost exceeds the local merge threshold",()=>{
  assert.deepEqual(captureDamage([
    {x:1,y:1,width:2,height:2},
    {x:6,y:3,width:2,height:2},
  ],null,null,100,100),[
    {x:1,y:1,width:2,height:2},
    {x:6,y:3,width:2,height:2},
  ]);
});

test("clustered damage reduces scissor draws within a bounded extra-area budget", () => {
  const patches = Array.from({ length: 24 }, (_value, index) => ({
    x: (index % 4) * 4,
    y: Math.floor(index / 4) * 4,
    width: 2,
    height: 2,
  }));
  const damage = captureDamage(patches, null, null, 100, 100);

  assert.ok(damage.length <= 16, `expected a draw budget of 16, got ${damage.length}`);
  for (const patch of patches) {
    assert.ok(damage.some(rect =>
      patch.x >= rect.x && patch.y >= rect.y &&
      patch.x + patch.width <= rect.x + rect.width &&
      patch.y + patch.height <= rect.y + rect.height,
    ), `damage plan omitted patch at ${patch.x},${patch.y}`);
  }
  const shadedPixels = damage.reduce((total, rect) => total + rect.width * rect.height, 0);
  const sourcePixels = patches.reduce((total, rect) => total + rect.width * rect.height, 0);
  assert.ok(shadedPixels - sourcePixels <= 50, "coalescing stays within 0.5 percent of the 100×100 surface");
});

test("dense 64-rect budget reduction filters expensive candidates and respects the extra-area cap",()=>{
  const patches=Array.from({length:64},(_value,index)=>({x:(index%8)*20,y:Math.floor(index/8)*20,width:2,height:2}));
  const damage=captureDamage(patches,null,null,1_024,1_024,8);
  assert.ok(damage.length<=8);
  const shadedPixels=damage.reduce((total,rect)=>total+rect.width*rect.height,0);
  assert.ok(shadedPixels-patches.length<=Math.floor(1_024*1_024*0.005));
});

test("contained-rect premerges share the frame-wide extra-area budget",()=>{
  const patches=Array.from({length:14},(_,index)=>{
    const x=(index%7)*14,y=Math.floor(index/7)*50+10;
    return [{x,y,width:1,height:1},{x:x+1,y:y+2,width:1,height:1}];
  }).flat();
  const damage=captureDamage(patches,null,null,100,100,8);
  const sourceArea=patches.reduce((area,rect)=>area+rect.width*rect.height,0);
  const plannedArea=damage.reduce((area,rect)=>area+rect.width*rect.height,0);
  assert.ok(plannedArea-sourceArea<=50,"all merge stages together stay within the 0.5 percent frame budget");
});

test("a lower GPU-driven draw budget uses only the existing bounded coalescing area", () => {
  const patches = Array.from({ length: 24 }, (_value, index) => ({
    x: (index % 6) * 3,
    y: Math.floor(index / 6) * 3,
    width: 1,
    height: 1,
  }));
  const normal = captureDamage(patches, null, null, 200, 100);
  const pressured = captureDamage(patches, null, null, 200, 100, 8);

  assert.ok(normal.length <= 16);
  assert.ok(pressured.length <= 8);
  for (const patch of patches) {
    assert.ok(pressured.some(rect => patch.x >= rect.x && patch.y >= rect.y &&
      patch.x + patch.width <= rect.x + rect.width && patch.y + patch.height <= rect.y + rect.height));
  }
  const shadedPixels = pressured.reduce((total, rect) => total + rect.width * rect.height, 0);
  assert.ok(shadedPixels - patches.length <= 100, "the dynamic draw budget keeps the 0.5 percent per-frame area cap");
});

test("widely separated damage is not merged beyond the extra-area budget", () => {
  assert.deepEqual(captureDamage([
    { x: 0, y: 0, width: 1, height: 1 },
    { x: 99, y: 99, width: 1, height: 1 },
  ], null, null, 100, 100), [
    { x: 0, y: 0, width: 1, height: 1 },
    { x: 99, y: 99, width: 1, height: 1 },
  ]);
});
