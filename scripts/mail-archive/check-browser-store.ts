/** Actual Chromium IndexedDB, not an in-memory IDB compatibility substitute. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { buildBrowserHarness } from "../build-browser-harness.mjs";
import { chromium, type Browser } from "@playwright/test";
import { portableExportFixture } from "../../test/support/portable-export.ts";
import { createHash } from "node:crypto";

test(
  "actual browser index commits bounded owned pages, rejects collisions, survives reload and clears only the cancelled operation",
  { timeout: 60_000 },
  async (testContext) => {
    const built = await buildBrowserHarness({
      contents:
        'export {createBrowserArchiveStore} from "./src/web/archive-store.ts"; export {createArchiveV2Writer} from "./src/core/portable-v2-writer.ts"; export {parseArchiveV2} from "./src/core/portable-v2-reader.ts"; export {archiveSha256} from "./src/core/archive-hash.ts"; export {encodeArchiveJson} from "./src/core/archive-json.ts"; export {prepareArchiveV2Metadata} from "./src/core/portable-v2-metadata.ts";',
      sourcefile: "archive-browser-check.ts",
      globalName: "SenloArchiveTest",
    });
    const script = built;
    const server = createServer((req, res) => {
      res.writeHead(200, {
        "Content-Type": req.url === "/adapter.js" ? "text/javascript" : "text/html",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'",
      });
      res.end(
        req.url === "/adapter.js"
          ? script
          : '<!doctype html><title>Private archive index test</title><script src="/adapter.js"></script>',
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext(),
        page = await context.newPage();
      await page.goto(origin);
      const result = await page.evaluate(`(async()=>{
      IDBObjectStore.prototype.getAll=()=>{throw Error('unbounded_getAll')};
      IDBObjectStore.prototype.getAllKeys=()=>{throw Error('unbounded_getAllKeys')};
      const create=SenloArchiveTest.createBrowserArchiveStore,encode=s=>new TextEncoder().encode(s),decode=b=>new TextDecoder().decode(b),assert=(condition,name)=>{if(!condition)throw Error(name)};
      const rejected=async(operation,code)=>{try{await operation;throw Error('missing_failure')}catch(error){assert(error.code===code,'expected_'+code)}};
      const id='10000000-0000-4000-8000-000000000001',controller=new AbortController(),first=await create({id,signal:controller.signal}),peer=await create();
      const source=encode('opaque source metadata'),pending=first.insert('index/b',source);source.fill(0);assert(await pending,'first_insert');
      assert(!await first.insert('index/b',encode('overwrite')),'immutable');const read=await first.get('index/b');assert(decode(read)==='opaque source metadata','owned_write');read.fill(0);assert(decode(await first.get('index/b'))==='opaque source metadata','owned_read');
      const winners=await Promise.all(Array.from({length:12},(_,i)=>first.insert('concurrent/a',encode(String(i)))));assert(winners.filter(Boolean).length===1,'one_winner');assert(decode(await first.get('concurrent/a'))==='0','first_winner');
      for(const key of ['index/a','index/aa','index/a-','index/0','index/z','index/_','index/a/0'])await first.insert(key,encode(key));
      const keys=[];let cursor;do{const p=await first.page({prefix:'index/',after:cursor,limit:3});assert(p.records.length<=3,'page_count');keys.push(...p.records.map(r=>r.key));cursor=p.nextCursor??undefined}while(cursor);
      assert(JSON.stringify(keys)===JSON.stringify(['index/0','index/_','index/a','index/a-','index/a/0','index/aa','index/b','index/z']),'ordered_keys');
      for(let i=0;i<4;i++)await first.insert('large/'+i,new Uint8Array(700000).fill(i));let c;const large=[];do{const p=await first.page({prefix:'large/',after:c});assert(p.records.length===1 && p.records[0].bytes.length===700000,'byte_page');large.push(p.records[0].key);c=p.nextCursor??undefined}while(c);assert(large.length===4,'all_large');
      await rejected(first.page({prefix:'index/',after:'foreign/a'}),'invalid');await rejected(first.insert('É',encode('private')),'invalid');await rejected(first.insert('oversize',new Uint8Array(1048577)),'invalid');
      await rejected(create({id}),'invalid');assert(await first.count('index/')===8,'collision_preserved');
      await peer.insert('index/a',encode('peer'));const writing=first.insert('cancel/a',new Uint8Array(1048576));controller.abort();await rejected(writing,'closed');await rejected(first.count(),'closed');await first.dispose();await first.dispose();assert(decode(await peer.get('index/a'))==='peer','peer_preserved');await peer.dispose();
      assert(!(await indexedDB.databases()).some(db=>db.name==='senlo.mail-archive.v2.'+id),'cancel_deleted');
      const readController=new AbortController(),readStore=await create({signal:readController.signal});await readStore.insert('late/read',encode('private read'));
      const originalRead=Blob.prototype.arrayBuffer;let releaseRead,beganRead;const waitingRead=new Promise(resolve=>{releaseRead=resolve}),reading=new Promise(resolve=>{beganRead=resolve});
      Blob.prototype.arrayBuffer=function(){beganRead();return waitingRead.then(()=>originalRead.call(this))};
      try{const pendingRead=readStore.get('late/read');await reading;readController.abort();releaseRead();await rejected(pendingRead,'closed');await readStore.dispose();}finally{Blob.prototype.arrayBuffer=originalRead;releaseRead();await readStore.dispose();}
      const persistentId='10000000-0000-4000-8000-000000000002',persistent=await create({id:persistentId});
      // >32 MiB of index data, generated and committed a bounded record at a time.
      for(let i=0;i<100;i++){const b=new Uint8Array(384*1024).fill(i);await persistent.insert('stress/'+String(i).padStart(4,'0'),b)}
      assert(await persistent.count('stress/')===100,'large_index_count');
      let after,total=0,pages=0;do{const p=await persistent.page({prefix:'stress/',after});assert(p.records.reduce((n,r)=>n+r.bytes.length,0)<=1048576,'stress_page_bytes');total+=p.records.length;pages++;after=p.nextCursor??undefined}while(after);assert(total===100 && pages===50,'large_index_pages');
      return {owned:true,concurrency:true,cancelled:true,isolated:true,records:100,indexBytes:100*384*1024,pages,persistentId};
    })()`);
      assert.deepEqual(result, {
        owned: true,
        concurrency: true,
        cancelled: true,
        isolated: true,
        records: 100,
        indexBytes: 39_321_600,
        pages: 50,
        persistentId: "10000000-0000-4000-8000-000000000002",
      });
      await page.reload();
      const persisted = await page.evaluate(
        `(async()=>{const name='senlo.mail-archive.v2.10000000-0000-4000-8000-000000000002';const db=await new Promise((resolve,reject)=>{const r=indexedDB.open(name,1);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(Error('open'))});const count=await new Promise(resolve=>{const r=db.transaction('records').objectStore('records').count();r.onsuccess=()=>resolve(r.result)});const value=await new Promise(resolve=>{const r=db.transaction('records').objectStore('records').get('stress/0099');r.onsuccess=()=>resolve(r.result)});db.close();await new Promise((resolve,reject)=>{const r=indexedDB.deleteDatabase(name);r.onsuccess=resolve;r.onerror=reject});const bytes=new Uint8Array(await value.arrayBuffer());return {count,size:bytes.length,exact:bytes.every(b=>b===99)}})()`,
      );
      assert.deepEqual(persisted, { count: 100, size: 393_216, exact: true });
      const fixture = await portableExportFixture(1),
        record = fixture.records[0]!;
      record.metadata.message.text = "\u0000".repeat(60_000);
      record.metadata.message.senderName = "🌿".repeat(40_000);
      record.metadata.preservedOriginal!.metadata = JSON.stringify({
        future: '\\"\n🌿'.repeat(70_000),
      });
      const inventory = createHash("sha256").update(
          createHash("sha256").update("senlo-portable-inventory-v2").digest(),
        ),
        item = Buffer.from(
          JSON.stringify({
            fingerprint: record.metadata.fingerprint,
            id: record.metadata.message.id,
          }),
        ),
        length = Buffer.alloc(4);
      length.writeUInt32BE(item.length);
      inventory.update(length).update(item);
      const packet = {
        mailbox: fixture.mailbox,
        metadata: record.metadata,
        eml: [...record.eml],
        attachment: [...record.attachment],
        inventorySha256: inventory.digest("hex"),
      };
      const roundtrip = await page.evaluate<{
        volumes: number;
        descriptorBytes: number;
        evidenceBytes: number;
        exact: boolean;
        cancelled: boolean;
      }>(`(async()=>{const packet=${JSON.stringify(packet)};

        const {createBrowserArchiveStore:create,createArchiveV2Writer:write,parseArchiveV2:parse,archiveSha256:hash,prepareArchiveV2Metadata:prepare}=SenloArchiveTest;
        const assert=(condition,name)=>{if(!condition)throw Error(name)},meta=packet.metadata,raw=new Uint8Array(packet.eml),file=new Uint8Array(packet.attachment),{preservedOriginal,...rest}=meta,prepared=prepare(rest,preservedOriginal),before=[...prepared.beforeMime()];
        assert(hash(new TextEncoder().encode('abc'))==='ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad','browser_hash');
        async function* messages(){async function* objects(){yield* before;yield {role:'mime',id:null,size:raw.length,sha256:hash(raw),async read(start,end){return raw.subarray(start,end)}};yield prepared.attachment(0);yield {role:'attachment',id:meta.attachments[0].id,size:file.length,sha256:hash(file),async read(start,end){return file.subarray(start,end)}}}yield {id:meta.message.id,fingerprint:meta.fingerprint,objects:objects()}}
        const files=new Map(),writer=await write({exportId:'10000000-0000-4000-8000-000000000004',createdAt:'2026-10-17T00:00:00Z',mailbox:packet.mailbox,totalCount:1,messages:messages(),volumeBytes:1048576,store:signal=>create({signal}),verifyInventory:async value=>{assert(value.totalCount===1 && value.inventorySha256===packet.inventorySha256,'independent_inventory')}});
        try{for(;;){const volume=await writer.nextVolume();if(!volume)break;files.set(volume.filename,new File([volume.bytes],volume.filename));}const final=await writer.finalManifest();files.set('manifest.json',new File([final.bytes],'manifest.json'));}finally{await writer.dispose()}
        const source={async *filenames(){yield* files.keys()},async get(path){const file=files.get(path);return file ? {path,size:file.size,lastModified:file.lastModified,async read(start,end){assert(end-start<=1048576,'file_read_bound');return new Uint8Array(await file.slice(start,end).arrayBuffer())}}:null}};
        const plan=await parse(source,{store:signal=>create({signal})});let volumes;
        try{volumes=plan.root.volumeCount;assert((await plan.page()).entries.length===1,'plan_page');assert((await plan.descriptor(0)).message.text===meta.message.text,'current_body');assert((await plan.evidence(0)).metadata===meta.preservedOriginal.metadata,'opaque_evidence');let total=0;for await(const part of plan.objectBytes(0,'mime')){assert(part.every((byte,index)=>byte===raw[total+index]),'exact_mime');total+=part.length}assert(total===raw.length,'mime_count')}finally{await plan.dispose()}
        const controller=new AbortController(),id='10000000-0000-4000-8000-000000000003';let cancelled=false;
        try{await parse(source,{signal:controller.signal,store:signal=>create({id,signal}),progress:()=>controller.abort()})}catch(error){cancelled=error.name==='AbortError'}
        assert(cancelled,'cancelled_preflight');assert(!(await indexedDB.databases()).some(db=>db.name==='senlo.mail-archive.v2.'+id),'cancelled_index_removed');
        return {volumes,descriptorBytes:before[0].size,evidenceBytes:before.find(object=>object.role==='source-metadata').size,exact:true,cancelled:true};
      })()`);
      assert.ok(roundtrip.volumes > 1);
      assert.ok(roundtrip.descriptorBytes > 256 * 1024);
      assert.ok(roundtrip.evidenceBytes > 256 * 1024);
      assert.equal(roundtrip.exact, true);
      assert.equal(roundtrip.cancelled, true);
      await context.close();
      const quotaContext = await browser.newContext(),
        quotaPage = await quotaContext.newPage();
      await quotaPage.goto(origin);
      const session = await quotaContext.newCDPSession(quotaPage);
      await session.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 1024 * 1024 });
      const quotaState = await session.send("Storage.getUsageAndQuota", { origin });
      assert.equal(quotaState.overrideActive, true);
      assert.equal(quotaState.quota, 1024 * 1024);
      const quota = await quotaPage.evaluate(
        `(async()=>{const store=await SenloArchiveTest.createBrowserArchiveStore();try{const bytes=new Uint8Array(1048576);for(let i=0;i<bytes.length;i+=65536)crypto.getRandomValues(bytes.subarray(i,i+65536));try{await store.insert('quota/a',bytes);return {code:'unexpected_success'}}catch(error){return {code:error.code,count:await store.count(),stored:await store.get('quota/a')}}}finally{await store.dispose()}})()`,
      );
      assert.deepEqual(quota, { code: "quota", count: 0, stored: null });
      await session.send("Storage.overrideQuotaForOrigin", { origin });
      await quotaContext.close();
      testContext.diagnostic(
        JSON.stringify({
          indexLogicalBytes: 39321600,
          indexPages: 50,
          ...roundtrip,
          quotaRefused: true,
          lateReadFenced: true,
        }),
      );
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);
