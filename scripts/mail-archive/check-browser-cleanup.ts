/** Actual cross-tab Web Locks + IndexedDB. No compatibility shim or time-based lease. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { buildBrowserHarness } from "../build-browser-harness.mjs";
import { chromium, type Browser, type Page } from "@playwright/test";

const scope = "account:workspace",
  foreign = "other-account:workspace";
const hash = (value: string) =>
  createHash("sha256").update(Buffer.from(value, "utf16le")).digest("hex");
const fixture = `(() => {
  const api=SenloCleanup, encode=s=>new TextEncoder().encode(s), decode=b=>new TextDecoder().decode(b);
  const assert=(value,name)=>{if(!value)throw Error(name)}, enumerate=indexedDB.databases.bind(indexedDB);
  const rejected=async(operation,code)=>{try{await operation;throw Error('missing_failure')}catch(error){if(code)assert(error.code===code,'expected_'+code)}};
  const violations={enumeration:0,sourceReads:0},forbidden=key=>{violations[key]++;throw Error('forbidden_'+key)};
  IDBObjectStore.prototype.getAll=()=>forbidden('enumeration');
  IDBObjectStore.prototype.getAllKeys=()=>forbidden('enumeration');
  indexedDB.databases=()=>forbidden('enumeration');
  const originalTransaction=IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction=function(...args){if(window.fx?.cleaning&&this.name.startsWith('senlo.mail-archive.v2.'))forbidden('sourceReads');return originalTransaction.apply(this,args)};
  async function database(name){return new Promise((resolve,reject)=>{const r=indexedDB.open(name,1);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)})}
  async function record(value,remove=false){const db=await database('senlo.mail-archive.review-registry.v1');try{await new Promise((resolve,reject)=>{const tx=db.transaction('reviews','readwrite');tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);if(remove)tx.objectStore('reviews').delete(value.id);else tx.objectStore('reviews').put(value)})}finally{db.close()}}
  async function rawRead(id,key){const db=await database(api.name(id));try{const blob=await new Promise((resolve,reject)=>{const r=db.transaction('records').objectStore('records').get(key);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});return await blob.text()}finally{db.close()}}
  async function cleanup(key,options){fx.cleaning=true;try{return await api.cleanup(key,options)}finally{fx.cleaning=false}}
  window.fx={api,assert,encode,decode,rejected,enumerate,database,record,rawRead,cleanup,violations,stores:[]};
})()`;

test(
  "managed browser indexes survive active-peer cleanup, reclaim only owned orphans in bounded pages and preserve data across failures",
  { timeout: 60_000 },
  async (t) => {
    const built = await buildBrowserHarness({
      contents:
        'export {createManagedBrowserArchiveStore as create, cleanupBrowserArchiveReviews as cleanup, archiveReviewStorageSupported as supported} from "./src/web/archive-review-storage.ts"; export {createBrowserArchiveStore as legacy, browserArchiveStoreName as name} from "./src/web/archive-store.ts";',
      sourcefile: "archive-cleanup-browser-check.ts",
      globalName: "SenloCleanup",
    });
    const server = createServer((request, response) => {
      response.writeHead(200, {
        "Content-Type": request.url === "/adapter.js" ? "text/javascript" : "text/html",
        "Content-Security-Policy": "default-src 'self'; script-src 'self'",
      });
      response.end(
        request.url === "/adapter.js"
          ? built
          : '<!doctype html><title>Private review cleanup check</title><script src="/adapter.js"></script>',
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({ headless: true });
      const context = await browser.newContext(),
        a = await context.newPage(),
        b = await context.newPage(),
        c = await context.newPage();
      async function open(page: Page) {
        await page.goto(`http://127.0.0.1:${(address as { port: number }).port}`);
        await page.evaluate(fixture);
      }
      for (const page of [a, b, c]) await open(page);
      const id = "20000000-0000-4000-8000-000000000001",
        peerId = "20000000-0000-4000-8000-000000000002";
      await a.evaluate(
        `(async()=>{fx.assert(fx.api.supported(),'locks_supported');fx.store=await fx.api.create({scope:${JSON.stringify(scope)},id:${JSON.stringify(id)}});await fx.store.insert('private/body',fx.encode('owned exact source'))})()`,
      );
      await c.evaluate(
        `(async()=>{fx.store=await fx.api.create({scope:${JSON.stringify(foreign)},id:${JSON.stringify(peerId)}});await fx.store.insert('private/body',fx.encode('foreign exact source'))})()`,
      );
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 0,
        inUse: 1,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });
      assert.equal(
        await a.evaluate("(async()=>fx.decode(await fx.store.get('private/body')))()"),
        "owned exact source",
      );
      await a.reload();
      await a.evaluate(fixture);
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 1,
        inUse: 0,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });
      assert.equal(
        await c.evaluate("(async()=>fx.decode(await fx.store.get('private/body')))()"),
        "foreign exact source",
      );
      assert.equal(
        await b.evaluate(
          `(async()=>!(await fx.enumerate()).some(d=>d.name===fx.api.name(${JSON.stringify(id)})))()`,
        ),
        true,
      );
      await c.close();
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 0,
        inUse: 0,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });
      assert.equal(
        await b.evaluate(`fx.rawRead(${JSON.stringify(peerId)},'private/body')`),
        "foreign exact source",
      );
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(foreign)})`), {
        removed: 1,
        inUse: 0,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });

      await b.evaluate(
        `(async()=>{const controller=new AbortController(),first=await fx.api.create({scope:${JSON.stringify(scope)},signal:controller.signal}),peer=await fx.api.create({scope:${JSON.stringify(scope)}});await first.insert('private/body',fx.encode('cancelled local source'));await peer.insert('private/body',fx.encode('live local source'));controller.abort();await first.dispose();await first.dispose();const kept=await fx.cleanup(${JSON.stringify(scope)});fx.assert(kept.inUse===1&&kept.removed===0&&kept.failed===0,'same_tab_live_protected');fx.assert(fx.decode(await peer.get('private/body'))==='live local source','cancel_peer_preserved');await peer.dispose();await peer.dispose();const empty=await fx.cleanup(${JSON.stringify(scope)});fx.assert(empty.inUse===0&&empty.removed===0&&empty.failed===0,'normal_dispose_retired_registry')})()`,
      );

      await a.evaluate(
        `(async()=>{for(let i=1;i<=45;i++){const id='30000000-0000-4000-8000-'+String(i).padStart(12,'0'),store=await fx.api.create({scope:${JSON.stringify(scope)},id});await store.insert('private/body',fx.encode(String(i)));fx.stores.push(store)}})()`,
      );
      await a.reload();
      await a.evaluate(fixture);
      const pages = await b.evaluate(
        `(async()=>{const pages=[];let after;do{const p=await fx.cleanup(${JSON.stringify(scope)},{after});pages.push(p);after=p.nextCursor??undefined}while(after);return pages})()`,
      );
      assert.deepEqual(
        (pages as { removed: number }[]).map((page) => page.removed),
        [20, 20, 5],
      );
      assert.ok(
        (pages as { inUse: number; kept: number; failed: number }[]).every(
          (page) => !page.inUse && !page.kept && !page.failed,
        ),
      );

      const reserved = "40000000-0000-4000-8000-000000000001",
        collision = "40000000-0000-4000-8000-000000000003";
      await b.evaluate(
        `(async()=>{fx.legacy=await fx.api.legacy({id:${JSON.stringify(reserved)}});await fx.legacy.insert('private/body',fx.encode('unattributed source'));await fx.record({id:${JSON.stringify(reserved)},scope:${JSON.stringify(hash(scope))},token:'40000000-0000-4000-8000-000000000002',state:'reserved'})})()`,
      );
      await a.evaluate(
        `(async()=>{let acquired;const ready=new Promise(r=>{acquired=r}),hold=new Promise(r=>{fx.releaseReservation=r});fx.reservationLock=navigator.locks.request('senlo.archive-review:'+${JSON.stringify(reserved)},async lock=>{fx.assert(!!lock,'reservation_lock');acquired();await hold});await ready})()`,
      );
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 0,
        inUse: 1,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });
      await a.evaluate("(async()=>{fx.releaseReservation();await fx.reservationLock})()");
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 0,
        inUse: 0,
        kept: 1,
        failed: 0,
        nextCursor: null,
      });
      assert.equal(
        await b.evaluate("(async()=>fx.decode(await fx.legacy.get('private/body')))()"),
        "unattributed source",
      );
      await b.evaluate("fx.legacy.dispose()");
      await b.evaluate(
        `(async()=>{fx.legacy=await fx.api.legacy({id:${JSON.stringify(collision)}});await fx.legacy.insert('private/body',fx.encode('preexisting source'));await fx.rejected(fx.api.create({scope:${JSON.stringify(scope)},id:${JSON.stringify(collision)}}),'invalid');fx.assert(fx.decode(await fx.legacy.get('private/body'))==='preexisting source','collision_preserved');await fx.legacy.dispose()})()`,
      );
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 0,
        inUse: 0,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });

      const quotaIds = [
        "50000000-0000-4000-8000-000000000001",
        "50000000-0000-4000-8000-000000000002",
      ];
      await b.evaluate(
        `(async()=>{for(const [method,id] of [['add',${JSON.stringify(quotaIds[0])}],['put',${JSON.stringify(quotaIds[1])}]]){const original=IDBObjectStore.prototype[method];IDBObjectStore.prototype[method]=function(...args){if(this.name==='reviews')throw new DOMException('Quota refused','QuotaExceededError');return original.apply(this,args)};try{await fx.rejected(fx.api.create({scope:${JSON.stringify(scope)},id}),'quota')}finally{IDBObjectStore.prototype[method]=original}fx.assert(!(await fx.enumerate()).some(d=>d.name===fx.api.name(id)),'quota_admitted_no_index');fx.assert(await navigator.locks.request('senlo.archive-review:'+id,{ifAvailable:true},lock=>!!lock),'quota_released_lock')}})()`,
      );
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 0,
        inUse: 0,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });

      const blocked = "60000000-0000-4000-8000-000000000001";
      await a.evaluate(
        `(async()=>{fx.store=await fx.api.create({scope:${JSON.stringify(scope)},id:${JSON.stringify(blocked)}});await fx.store.insert('private/body',fx.encode('blocked source'))})()`,
      );
      await a.reload();
      await a.evaluate(fixture);
      await b.evaluate(
        `(async()=>{fx.blocker=await fx.database(fx.api.name(${JSON.stringify(blocked)}))})()`,
      );
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 0,
        inUse: 0,
        kept: 0,
        failed: 1,
        nextCursor: null,
      });
      await b.evaluate("fx.blocker.close()");
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 1,
        inUse: 0,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });

      const retirement = "60000000-0000-4000-8000-000000000002";
      await a.evaluate(
        `(async()=>{fx.store=await fx.api.create({scope:${JSON.stringify(scope)},id:${JSON.stringify(retirement)}});await fx.store.insert('private/body',fx.encode('retirement source'))})()`,
      );
      await a.reload();
      await a.evaluate(fixture);
      const failedRetirement = await b.evaluate(
        `(async()=>{const original=IDBObjectStore.prototype.delete;IDBObjectStore.prototype.delete=function(...args){if(this.name==='reviews')throw new DOMException('Removal refused','UnknownError');return original.apply(this,args)};try{return await fx.cleanup(${JSON.stringify(scope)})}finally{IDBObjectStore.prototype.delete=original}})()`,
      );
      assert.deepEqual(failedRetirement, {
        removed: 0,
        inUse: 0,
        kept: 0,
        failed: 1,
        nextCursor: null,
      });
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 1,
        inUse: 0,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });

      const valid = "70000000-0000-4000-8000-000000000001",
        malformed = "70000000-0000-4000-8000-000000000002";
      await a.evaluate(
        `(async()=>{fx.store=await fx.api.create({scope:${JSON.stringify(scope)},id:${JSON.stringify(valid)}});await fx.store.insert('private/body',fx.encode('must survive malformed registry'))})()`,
      );
      await a.reload();
      await a.evaluate(fixture);
      await b.evaluate(
        `fx.record({id:${JSON.stringify(malformed)},scope:${JSON.stringify(hash(scope))},token:'70000000-0000-4000-8000-000000000003',state:'invalid'})`,
      );
      await b.evaluate(`fx.rejected(fx.cleanup(${JSON.stringify(scope)}),'io')`);
      assert.equal(
        await b.evaluate(`fx.rawRead(${JSON.stringify(valid)},'private/body')`),
        "must survive malformed registry",
      );
      await b.evaluate(`fx.record({id:${JSON.stringify(malformed)}},true)`);
      await b.evaluate(
        `(async()=>{const controller=new AbortController();controller.abort();await fx.rejected(fx.cleanup(${JSON.stringify(scope)},{signal:controller.signal}),'closed');await fx.rejected(fx.api.create({scope:${JSON.stringify(scope)},signal:controller.signal}),'closed')})()`,
      );
      assert.deepEqual(await b.evaluate(`fx.cleanup(${JSON.stringify(scope)})`), {
        removed: 1,
        inUse: 0,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });

      await b.evaluate(
        `(async()=>{Object.defineProperty(navigator,'locks',{configurable:true,value:undefined});try{fx.assert(!fx.api.supported(),'unsupported_detected');await fx.rejected(fx.api.create({scope:${JSON.stringify(scope)}}),'io');await fx.rejected(fx.cleanup(${JSON.stringify(scope)}),'io')}finally{delete navigator.locks}})()`,
      );
      await a.evaluate(
        `(async()=>{fx.store=await fx.api.create({scope:String.fromCharCode(0xd800)});await fx.store.insert('private/body',fx.encode('exact opaque scope'))})()`,
      );
      await a.reload();
      await a.evaluate(fixture);
      assert.deepEqual(await b.evaluate("fx.cleanup(String.fromCharCode(0xd801))"), {
        removed: 0,
        inUse: 0,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });
      assert.deepEqual(await b.evaluate("fx.cleanup(String.fromCharCode(0xd800))"), {
        removed: 1,
        inUse: 0,
        kept: 0,
        failed: 0,
        nextCursor: null,
      });
      const violations = await b.evaluate("fx.violations");
      assert.deepEqual(violations, { enumeration: 0, sourceReads: 0 });
      await context.close();
      t.diagnostic(
        JSON.stringify({
          activePeerProtected: true,
          sameTabProtected: true,
          normalAndAbortedDisposal: true,
          activeReservationProtected: true,
          foreignScopePreserved: true,
          reloadOrphansRemoved: true,
          pagedOrphans: 45,
          pages: 3,
          maxPage: 20,
          unattributedPreserved: true,
          collisionPreserved: true,
          quotaRefused: true,
          blockedRetry: true,
          retirementRetry: true,
          malformedRefused: true,
          abortRefused: true,
          unsupportedRefused: true,
          exactScope: true,
          globalEnumeration: false,
          sourceReadsDuringCleanup: 0,
        }),
      );
    } finally {
      try {
        await browser?.close();
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    }
  },
);
