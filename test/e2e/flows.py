import asyncio, threading, http.server, tempfile, json, sys, urllib.parse
from playwright.async_api import async_playwright

class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        u=urllib.parse.urlparse(self.path); q=urllib.parse.parse_qs(u.query)
        self.send_response(200); self.send_header('Content-Type','text/html')
        for c in q.get('c',[]): self.send_header('Set-Cookie', c)
        self.end_headers()
        self.wfile.write(('<body><pre id=ck>'+self.headers.get('Cookie','')+'</pre></body>').encode())
    def log_message(self,*a): pass
srv=http.server.ThreadingHTTPServer(('127.0.0.1',0),H); PORT=srv.server_address[1]
threading.Thread(target=srv.serve_forever,daemon=True).start()
EXT=sys.argv[1]
RESULTS=[]
def check(name, ok, detail=''):
    RESULTS.append(ok); print(('PASS ' if ok else 'FAIL ')+name+('' if ok else '  -> '+str(detail)))
def url(path, cookies=()):
    return f'http://www.fix.localhost:{PORT}{path}?'+urllib.parse.urlencode([('c',c) for c in cookies])

async def main():
    async with async_playwright() as p:
        ctx=await p.chromium.launch_persistent_context(tempfile.mkdtemp(), channel='chromium', headless=True,
            args=[f'--disable-extensions-except={EXT}', f'--load-extension={EXT}'])
        sw=ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event('serviceworker', timeout=20000)
        async def ev(js, arg=None):
            return await sw.evaluate("async(arg)=>{"+js+"}", arg)
        page=await ctx.new_page()
        S='fix.localhost'
        live=lambda: ev("return (await chrome.cookies.getAll({domain:'fix.localhost'})).map(c=>({n:c.name,v:c.value,d:c.domain,p:c.path,ho:c.hostOnly,sec:c.secure,http:c.httpOnly,ss:c.sameSite,sess:c.session,exp:c.expirationDate||0})).sort((a,b)=>(a.n+a.d+a.p).localeCompare(b.n+b.d+b.p))")
        wipe=lambda: ev("for (const c of await chrome.cookies.getAll({domain:'fix.localhost'})) await chrome.cookies.remove({url:(c.secure?'https':'http')+'://'+c.domain.replace(/^\\./,'')+c.path,name:c.name}); return 1")

        # ---------- A. attribute fidelity of a save -> wipe -> restore round trip ----------
        attrs=['plain=1; Path=/','http=2; Path=/; HttpOnly','lax=3; Path=/; SameSite=Lax','strict=4; Path=/; SameSite=Strict',
               'none=5; Path=/; SameSite=None; Secure','__Host-h=6; Path=/; Secure','__Secure-s=7; Path=/; Secure; Domain=fix.localhost',
               'persist=8; Path=/; Max-Age=86400','sess=9; Path=/','deep=10; Path=/a/b']
        await page.goto(url('/',attrs))
        orig=await live()
        print('set by server:', len(orig), 'of', len(attrs))
        check('server cookies accepted by Chromium (incl. Secure on localhost, __Host-, SameSite=None)', len(orig)==len(attrs), [o['n'] for o in orig])
        A=(await ev("return (await L.saveCurrentAs('fix.localhost','A')).id"))
        B=(await ev("return (await L.newBlank('fix.localhost','B')).id"))
        check('newBlank really cleared the site', len(await live())==0, await live())
        r=await ev("return await L.switchTo('fix.localhost', arg)", A)
        restored=await live()
        check('switch back: no failures reported', r['failed']==0, r)
        def norm(l): return [{k:v for k,v in c.items() if k!='exp'} for c in l]
        check('restored cookies identical in name/value/domain/path/hostOnly/secure/httpOnly/sameSite/session', norm(restored)==norm(orig),
              [ (a,b) for a,b in zip(norm(restored),norm(orig)) if a!=b][:3] or (len(restored),len(orig)))
        pe=[c for c in orig if c['n']=='persist'][0]['exp']; pr=[c for c in restored if c['n']=='persist'][0]['exp']
        check('persistent cookie keeps its expiry', abs(pe-pr)<2, (pe,pr))

        # ---------- B. real greedy remove: host-only sid (www) vs domain sid (.fix.localhost) ----------
        await wipe()
        await page.goto(url('/',['sid=A-host; Path=/','a2=1; Path=/','a3=1; Path=/','a4=1; Path=/']))
        ga=await ev("return (await L.saveCurrentAs('fix.localhost','GA')).id")
        await wipe()
        await page.goto(url('/',['sid=B-domain; Path=/; Domain=fix.localhost','b2=1; Path=/','b3=1; Path=/','b4=1; Path=/']))
        gb=await ev("return (await L.saveCurrentAs('fix.localhost','GB')).id")
        await ev("return await L.switchTo('fix.localhost', arg)", ga)
        r=await ev("return await L.switchTo('fix.localhost', arg)", gb)
        l=await live()
        names={(c['n'],c['d'],c['v']) for c in l}
        check('greedy-remove case: B login (domain sid) is live after the switch', ('sid','.fix.localhost','B-domain') in names, names)
        check('greedy-remove case: A leftovers are gone', not any(c['v']=='A-host' for c in l), names)
        check('greedy-remove case: nothing reported failed', r['failed']==0, r)
        await page.goto(url('/'))
        sent=await page.inner_text('#ck')
        check('the server actually receives B cookies on the next request', 'sid=B-domain' in sent and 'b2=1' in sent and 'A-host' not in sent, sent)

        # ---------- C. real autosave via cookies.onChanged ----------
        await page.goto(url('/',['grown=NEW; Path=/']))
        await asyncio.sleep(2.2)
        snap=await ev("const r=await chrome.storage.local.get('sites'); const e=r.sites['fix.localhost']; return e.accounts[e.active].cookies.map(c=>c.name)")
        check('autosave (real onChanged + debounce) captured the cookie the server just set', 'grown' in snap, snap)

        # ---------- D. new blank / undo-with-discard in a real browser ----------
        blank=await ev("return (await L.newBlank('fix.localhost','Blank')).id")
        await page.goto(url('/',['csrf_anon=1; Path=/']))   # anonymous cookie after reload, not HttpOnly
        res=await ev("return await L.switchTo('fix.localhost', arg.id, {discard: arg.blank})", {'id':gb,'blank':blank})
        gone=await ev("const r=await chrome.storage.local.get('sites'); return !(arg in r.sites['fix.localhost'].accounts)", blank)
        check('undo-new-account drops the untouched blank account', gone and res.get('stashedId') is None, res)
        check('B login is back after undo', any(c['n']=='sid' and c['v']=='B-domain' for c in await live()), await live())

        # ---------- E. localStorage sync on a real tab ----------
        await ev("await L.setStorageSync('fix.localhost', true); return 1")
        await page.goto(url('/'))
        await page.evaluate("localStorage.clear(); localStorage.setItem('token','B-token'); localStorage.setItem('theme','dark')")
        ba=await ev("return (await L.newBlank('fix.localhost','C')).id")
        ls=await page.evaluate("JSON.stringify(Object.assign({},localStorage))")
        check('new account clears the open tab\'s localStorage', ls=='{}', ls)
        await page.evaluate("localStorage.setItem('token','C-token')")
        r=await ev("return await L.switchTo('fix.localhost', arg)", gb)
        ls=json.loads(await page.evaluate("JSON.stringify(Object.assign({},localStorage))"))
        check('switch restores that account\'s localStorage in the open tab', ls=={'token':'B-token','theme':'dark'}, ls)
        check('no storage failures', r.get('storageFailed')==0, r)
        await ev("await L.setStorageSync('fix.localhost', false); return 1")

        # ---------- F. context menu + badge + shortcut cycling in the real service worker ----------
        err=await ev("try { await B.buildMenus(); return 'ok' } catch(e){ return String(e) }")
        check('context menu builds without errors', err=='ok', err)
        cnt=await ev("return await new Promise(r=>chrome.contextMenus.removeAll(()=>r('removeAll ok')))")
        await page.bring_to_front()
        before=await ev("const r=await chrome.storage.local.get('sites'); const e=r.sites['fix.localhost']; return e.active")
        await ev("await B.cycle(1); return 1")
        after=await ev("const r=await chrome.storage.local.get('sites'); const e=r.sites['fix.localhost']; return e.active")
        check('keyboard-shortcut cycling switches to another account', before!=after, (before,after))

        # ---------- G. partitioned (CHIPS) cookies are saved, cleared and restored per partition ----------
        allp="(await chrome.cookies.getAll({domain:'fix.localhost', partitionKey:{}}))"
        pwipe=lambda: ev("for (const c of "+allp+") await chrome.cookies.remove({url:(c.secure?'https':'http')+'://'+c.domain.replace(/^\\./,'')+c.path,name:c.name,...(c.partitionKey?{partitionKey:c.partitionKey}:{})}); return 1")
        plive=lambda: ev("return "+allp+".map(c=>({n:c.name,v:c.value,pk:c.partitionKey?c.partitionKey.topLevelSite:null})).sort((a,b)=>(a.n+a.v).localeCompare(b.n+b.v))")
        await pwipe()
        await page.goto(url('/',['sid=A; Path=/','pck=A-own; Path=/; Secure; Partitioned; SameSite=None']))
        # a second partition of the same cookie name, as an embedded widget on another site would have it
        mk=("return !!(await chrome.cookies.set({url:'https://www.fix.localhost/',name:'pck',value:arg,path:'/',secure:true,sameSite:'no_restriction',"
            "partitionKey:{topLevelSite:'https://other.example'}}))")
        okset=await ev(mk,'A-emb')
        base=await plive()
        check('probe: default getAll hides partitioned cookies, partitionKey:{} shows them',
              await ev("return (await chrome.cookies.getAll({domain:'fix.localhost'})).filter(c=>c.name==='pck').length")==0 and sum(1 for c in base if c['n']=='pck')==2,
              (okset,base))
        PA=await ev("return (await L.saveCurrentAs('fix.localhost','PA')).id")
        saved=await ev("const r=await chrome.storage.local.get('sites'); return r.sites['fix.localhost'].accounts[arg].cookies.filter(c=>c.partitionKey).map(c=>[c.value,c.partitionKey.topLevelSite])",PA)
        check('snapshot contains both partitioned cookies with their partitionKey', len(saved)==2 and ['A-emb','https://other.example'] in saved, saved)
        PB=await ev("return (await L.newBlank('fix.localhost','PB')).id")
        left=await plive()
        check('newBlank clears partitioned cookies in every partition too', left==[], left)
        await page.goto(url('/',['sid=B; Path=/','pck=B-own; Path=/; Secure; Partitioned; SameSite=None']))
        await ev("await L.autosave('fix.localhost'); return 1")
        r=await ev("return await L.switchTo('fix.localhost', arg)", PA)
        after=await plive()
        check('switch to A: no failures', r['failed']==0, r)
        check('switch to A restores both partitions, no leftovers of B', sorted(c['v'] for c in after if c['n']=='pck')==['A-emb','A-own'] and not any(c['v'].startswith('B') for c in after), after)
        check('restored partitions keep their top-level site', {c['v']:c['pk'] for c in after if c['n']=='pck'}.get('A-emb')=='https://other.example', after)
        r=await ev("return await L.switchTo('fix.localhost', arg)", PB)
        after=await plive()
        check('switch to B drops the embedded partition of A', [c['v'] for c in after if c['n']=='pck']==['B-own'], after)
        await pwipe()
        await ctx.close()
asyncio.run(main())
print('\n%d/%d checks passed'%(sum(RESULTS),len(RESULTS)))
