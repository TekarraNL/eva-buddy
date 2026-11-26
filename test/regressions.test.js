const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const P = require('../pure.js');
const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// Load the actual content script with browser boundaries stubbed. Expose private
// functions only inside the test VM; the shipped extension exposes nothing extra.
function load(file, names, extras = {}) {
  const EB = { onTick(){}, onCapture(){}, onPointer(){}, onFeaturesChanged(){}, onRouteChange(){},
    captures: [], env:{key:'test'}, VERSION:'test', features:{}, ...extras.EB };
  const context = { __evaBuddy:EB, EBPure:P, URL, setTimeout, clearTimeout,
    location:{hostname:'euw.client.test.eva-online.cloud',pathname:'/financials/price-lists/1'},
    localStorage:{removeItem(){}}, document:{getElementById:()=>null},
    chrome:{storage:{local:{get:async()=>({})}}}, ...extras, __evaBuddy:EB };
  vm.runInNewContext(source(file).replace(/\}\)\(\);\s*$/, 'globalThis.probe = {'+names.join(',')+'};})();'), context);
  return context;
}

test('return response belongs to its requested order; latest empty result clears old return', () => {
  const cap = (id, rows) => ({endpoint:'GetReturnOrdersForOrder',requestBody:JSON.stringify({OrderID:id}),data:{Result:{Orders:rows}}});
  const ctx = load('orders.js',['orderHasReturnInCaptures'], {EB:{captures:[cap(111,[{ID:9}])]}});
  assert.equal(ctx.probe.orderHasReturnInCaptures('222'),false);
  assert.equal(ctx.probe.orderHasReturnInCaptures('111'),true);
  ctx.__evaBuddy.captures.unshift(cap(111,[]));
  assert.equal(ctx.probe.orderHasReturnInCaptures('111'),false);
});

test('consumer Backend ID requires a matching consumer ID', () => {
  const ctx=load('consumers.js',['getBackendIdFromCaptures'],{EB:{captures:[{endpoint:'GetUser',data:{Result:{ID:111,BackendID:'A'}}}]}});
  assert.equal(ctx.probe.getBackendIdFromCaptures('222'),null);
  assert.equal(ctx.probe.getBackendIdFromCaptures('111'),'A');
  ctx.__evaBuddy.captures.unshift({endpoint:'GetUser',data:{Result:{ID:222,BackendID:'B'}}});
  assert.equal(ctx.probe.getBackendIdFromCaptures('222'),'B');
});

test('permission extraction excludes badges and role keys separate hosts and IDs', () => {
  const ctx=load('roles-compare.js',['cellValue','scopeKey']);
  let original='OffOn';
  const cell={textContent:original,cloneNode(){return {textContent:original,querySelectorAll(){return [{remove:()=>{this.textContent='Off';}}];}};}};
  assert.equal(ctx.probe.cellValue(cell),'Off');
  assert.equal(cell.textContent,'OffOn');
  assert.notEqual(ctx.probe.scopeKey('a.test.eva-online.cloud','1'),ctx.probe.scopeKey('b.test.eva-online.cloud','1'));
  assert.notEqual(ctx.probe.scopeKey('a.test.eva-online.cloud','1'),ctx.probe.scopeKey('a.test.eva-online.cloud','2'));
});

test('barcode markup is escaped in hover tooltip', () => {
  const tip={dataset:{},style:{},getBoundingClientRect:()=>({width:100,height:100})};
  const ctx=load('tips.js',['indexProducts','showQrFor'],{
    document:{createElement:()=>tip,body:{appendChild(){},contains:()=>true}},
    window:{EvaQr:{toSvg:()=>'<svg></svg>'},innerWidth:1000,innerHeight:1000}
  });
  ctx.probe.indexProducts([{product_id:1,barcodes:['<img src=x onerror="alert(1)">']}]);
  ctx.probe.showQrFor('1',10,10);
  assert.ok(tip.innerHTML.includes('&lt;img'));
  assert.ok(!tip.innerHTML.includes('<img'));
});

test('fetch capture supports all header forms and init overrides Request headers', async () => {
  const XHR=function(){}; XHR.prototype={open(){},send(){},setRequestHeader(){}};
  const messages=[];
  const window={fetch:async()=>new Response('{}',{headers:{'content-type':'application/json'}}),addEventListener(){},postMessage:m=>messages.push(m)};
  vm.runInNewContext(source('page-hook.js'),{window,XMLHttpRequest:XHR,Headers,Request});
  for(const headers of [{Authorization:'example'},[['Authorization','example']],new Headers({Authorization:'example'})]) {
    await window.fetch('https://api.example/message/GetUser',{headers,body:'{}'});
  }
  await window.fetch(new Request('https://api.example/message/GetUser',{headers:{Authorization:'old'}}),{headers:{'X-Test':'new'}});
  for(let i=0;i<100 && messages.length<4;i++) await new Promise(r=>setTimeout(r,5));
  assert.equal(messages.length,4);
  for(const m of messages.slice(0,3)) assert.equal(m.requestHeaders.authorization,'example');
  assert.equal(messages[3].requestHeaders.authorization,undefined);
  assert.equal(messages[3].requestHeaders['x-test'],'new');
});

function overlayStub() {
  const node={style:{},hidden:false,textContent:'',innerHTML:'',querySelector(){return node;}};
  return {isConnected:true,querySelector:()=>node};
}

test('Create upload keeps target fixed when other adjustment captures arrive', async () => {
  const bodies=[];
  const ctx=load('price-csv.js',['runCreateUpload'],{EB:{evaApiCall:async(endpoint,body)=>{
    bodies.push(body); ctx.__evaBuddy.captures.unshift({endpoint:'ListPriceListManualInputAdjustments',requestBody:'{"PageConfig":{"Filter":{"PriceListAdjustmentID":999}}}'});
    return {status:200};
  }}});
  const state={defaultAdjId:'123',route:ctx.location.pathname,rows:[{BackendID:'A',Price:'1'},{BackendID:'B',Price:'2'}],errors:[],successCount:0,processedCount:0};
  await ctx.probe.runCreateUpload(state,overlayStub(),null);
  assert.deepEqual(bodies.map(b=>b.PriceListAdjustmentID),['123','123']);
});

for(const change of ['close','navigate']) test('upload stops further submissions on '+change,async()=>{
  let calls=0; const overlay=overlayStub();
  const ctx=load('price-csv.js',['runCreateUpload'],{EB:{evaApiCall:async()=>{
    calls++; if(change==='close') overlay.isConnected=false; else ctx.location.pathname='/financials/price-lists/2';
    return {status:200};
  }}});
  const state={defaultAdjId:'123',route:ctx.location.pathname,rows:[{BackendID:'A',Price:'1'},{BackendID:'B',Price:'2'}],errors:[],successCount:0,processedCount:0};
  await ctx.probe.runCreateUpload(state,overlay,null);
  assert.equal(calls,1); assert.equal(state.cancelled,true);
});

test('Push upload stops before another chunk when dialog closes', async () => {
  let calls=0; const overlay=overlayStub();
  const ctx=load('price-csv.js',['runPushUpload'],{EB:{evaApiCall:async()=>{
    calls++; overlay.isConnected=false; return {status:202};
  }}});
  const state={defaultAdjId:'123',route:ctx.location.pathname,
    rows:Array.from({length:5001},(_,i)=>({BackendID:String(i),Price:'1'})),
    errors:[],successCount:0,processedCount:0};
  await ctx.probe.runPushUpload(state,overlay,{backendID:'list',backendSystemID:'system'},'component');
  assert.equal(calls,1); assert.equal(state.cancelled,true); assert.equal(state.successCount,5000);
});

function incomingContext(apiCall, storeText='Organization unit 5603 Bergen Lagunen Storsenter') {
  const storeButton={textContent:storeText};
  return load('incoming-shipments.js',['processTask','isAutomatic','taskIsTerminal','selectedStore'],{
    EB:{evaApiCall:apiCall,getAuthHeaders:()=>null,isOwnUi:()=>false},
    location:{hostname:'euw.client.test.eva-online.cloud',pathname:'/tasks-new/incoming-shipment'},
    document:{querySelectorAll:selector=>selector.includes('button')?[storeButton]:[],getElementById:()=>null},
    sessionStorage:{getItem:()=>null,removeItem(){},setItem(){}},
  });
}

test('incoming shipment derives the active store instead of hard-coding 5603', () => {
  const ctx=incomingContext(async()=>({status:200,data:{}}),'Organization unit7711 Example Store');
  const store=ctx.probe.selectedStore();
  assert.equal(store.id,'7711');
  assert.equal(store.name,'Example Store');
});

test('incoming shipment skips non-automatic tasks without FullyReceiveShipment', async () => {
  const calls=[];
  const ctx=incomingContext(async(endpoint)=>{
    calls.push(endpoint);
    if(endpoint==='GetUserTaskDetails') return {status:200,data:{Result:{Details:{}}}};
    if(endpoint==='StartReceiveShipment') return {status:200,data:{Result:{ReceiveMethod:0,WorkSet:{ShipmentID:99}}}};
    throw new Error('FullyReceiveShipment must not be called');
  });
  const entry={taskId:'1',state:'queued'};
  await ctx.probe.processTask(entry);
  assert.deepEqual(calls,['GetUserTaskDetails','StartReceiveShipment']);
  assert.equal(entry.state,'skipped');
  assert.match(entry.message,/not Automatic/);
});

test('incoming shipment uses the guarded sequential endpoint order', async () => {
  const calls=[];
  const ctx=incomingContext(async(endpoint,body)=>{
    calls.push([endpoint,body]);
    if(endpoint==='GetUserTaskDetails') return {status:200,data:{Result:{Details:{}}}};
    if(endpoint==='StartReceiveShipment') {
      return {status:200,data:{Result:{ReceiveMethod:1,WorkSet:{ShipmentID:99}}}};
    }
    if(endpoint==='FullyReceiveShipment') return {status:200,data:{Result:{Success:true}}};
    return {status:500,data:{}};
  });
  const entry={taskId:'1',state:'queued'};
  await ctx.probe.processTask(entry);
  assert.deepEqual(calls.map(([endpoint])=>endpoint),[
    'GetUserTaskDetails','StartReceiveShipment','FullyReceiveShipment'
  ]);
  assert.equal(calls[2][1].ID,99);
  assert.equal(entry.state,'completed');
  assert.equal(entry.shipmentId,'99');
});

test('incoming shipment records the post-start receipt failure explicitly', async () => {
  const ctx=incomingContext(async(endpoint)=>{
    if(endpoint==='GetUserTaskDetails') return {status:200,data:{Result:{Details:{}}}};
    if(endpoint==='StartReceiveShipment') {
      return {status:200,data:{Result:{ReceiveMethod:1,WorkSet:{ShipmentID:99}}}};
    }
    return {status:500,data:{Error:{Message:'receive failed'}}};
  });
  const entry={taskId:'1',state:'queued'};
  await ctx.probe.processTask(entry);
  assert.equal(entry.state,'failed');
  assert.equal(entry.shipmentId,'99');
  assert.match(entry.message,/Task started.*receive failed/);
});

test('incoming shipment never refreshes the overview automatically', () => {
  const code=source('incoming-shipments.js');
  assert.ok(code.includes('class="eva-incoming-refresh">Refresh overview'));
  assert.ok(code.includes('refresh.addEventListener("click", () => location.reload())'));
  assert.ok(!code.includes('setTimeout(() => location.reload()'));
});

// -------- Tasks → Pickups --------
function loadPickups(responses, calls) {
  const noop = () => {};
  const doc = { addEventListener: noop, querySelector: () => null, querySelectorAll: () => [],
    getElementById: () => null, activeElement: null, documentElement: { classList: { toggle: noop, remove: noop } } };
  const EB = {
    getAuthHeaders: () => ({ authorization: 'x', 'eva-requested-organizationunitid': '1' }),
    isOwnUi: () => false,
    evaApiCall: async (endpoint, body, headers) => {
      calls.push({ endpoint, body, headers });
      const r = responses[endpoint];
      return typeof r === 'function' ? r(body) : (r || { status: 200, data: {} });
    },
  };
  return load('pickups.js', ['state', 'doStart', 'doVerify', 'doForceVerify', 'doComplete'], {
    EB, document: doc, history: { state: null, pushState: noop, replaceState: noop },
    localStorage: { getItem: (k) => k === 'evaRequestedOrganizationUnitID' ? '5705' : null },
    location: { pathname: '/orders/orders', search: '', hash: '' },
  });
}
const pickupDetail = (ctx) => {
  const task = { ID: 't1', Data: { OrderID: '42' } };
  ctx.probe.state.tasks = [task];
  ctx.probe.state.count = 1;
  const d = { task, ou: '5705', start: null, verified: false, completed: false, busy: null, confirm: null, error: null, code: '' };
  ctx.probe.state.detail = d;
  return d;
};

test('pickup flow runs Start → ParseBarcode → VerifyCustomer → Complete in the selected store', async () => {
  const calls = [];
  const ctx = loadPickups({
    StartReservationPickupTask: { status: 200, data: { OrderID: '42', ReservedLines: [{ Lines: [{ OrderLineID: '1', QuantityReserved: 1, Product: {} }] }] } },
    ParseBarcode: { status: 200, data: { Type: 'VERIFYCUSTOMER', Data: { OrderID: '42', VerificationCode: 'CODE9' } } },
  }, calls);
  const d = pickupDetail(ctx);
  await ctx.probe.doStart(d);
  d.code = 'qr-payload';
  await ctx.probe.doVerify(d);
  assert.equal(d.verified, true);
  await ctx.probe.doComplete(d);
  assert.equal(d.completed, true);
  assert.deepEqual(calls.map((c) => c.endpoint),
    ['StartReservationPickupTask', 'ParseBarcode', 'VerifyCustomer', 'CompleteReservationPickupTask']);
  assert.equal(calls[2].body.VerificationCode, 'CODE9');
  assert.equal(calls[3].body.UserTaskID, 't1');
  // Store header overrides the harvested one in the same casing — never a duplicate key.
  for (const c of calls) assert.deepEqual(Object.keys(c.headers), ['eva-requested-organizationunitid']);
  assert.equal(calls[0].headers['eva-requested-organizationunitid'], '5705');
  assert.equal(ctx.probe.state.tasks.length, 0);
});

test('pickup verify refuses a QR code that belongs to another order', async () => {
  const calls = [];
  const ctx = loadPickups({
    ParseBarcode: { status: 200, data: { Type: 'VERIFYCUSTOMER', Data: { OrderID: '99', VerificationCode: 'X' } } },
  }, calls);
  const d = pickupDetail(ctx);
  d.start = {};
  d.code = 'qr';
  await ctx.probe.doVerify(d);
  assert.equal(d.verified, false);
  assert.match(d.error, /order 99/);
  assert.deepEqual(calls.map((c) => c.endpoint), ['ParseBarcode']);
});

test('pickup typed code falls back to the raw value; failed complete keeps the task', async () => {
  const calls = [];
  const ctx = loadPickups({
    ParseBarcode: { status: 400, data: { Error: { Message: 'no handler' } } },
    CompleteReservationPickupTask: { status: 400, data: { Error: { Message: 'Order not paid' } } },
  }, calls);
  const d = pickupDetail(ctx);
  d.start = {};
  d.code = ' 123456 ';
  await ctx.probe.doVerify(d);
  assert.equal(calls[1].body.VerificationCode, '123456');
  await ctx.probe.doComplete(d);
  assert.equal(d.completed, false);
  assert.match(d.error, /Order not paid/);
  assert.equal(ctx.probe.state.tasks.length, 1);
});
