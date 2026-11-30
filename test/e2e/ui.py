import asyncio, threading, http.server, tempfile, json, sys, urllib.parse, os
from playwright.async_api import async_playwright
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        u=urllib.parse.urlparse(self.path); q=urllib.parse.parse_qs(u.query)
        self.send_response(200); self.send_header('Content-Type','text/html')
        for c in q.get('c',[]): self.send_header('Set-Cookie', c)
        self.end_headers(); self.wfile.write(('<body><pre id=ck>'+self.headers.get('Cookie','')+'</pre></body>').encode())
    def log_message(self,*a): pass
srv=http.server.ThreadingHTTPServer(('127.0.0.1',0),H); PORT=srv.server_address[1]
threading.Thread(target=srv.serve_forever,daemon=True).start()
EXT=sys.argv[1]; RESULTS=[]
def catalog(lang):
    # the browser UI language decides which catalog the extension shows (system language on macOS)
    for cand in (lang.replace('-','_'), lang.split('-')[0], 'en'):
        f=os.path.join(EXT,'_locales',cand,'messages.json')
        if os.path.exists(f): return json.load(open(f,encoding='utf-8'))
def tr(cat, key, *subs):
    import re
    return re.sub(r'\$(\d)', lambda m: str(subs[int(m.group(1))-1]), cat[key]['message'])
def check(name, ok, detail=''):
    RESULTS.append(ok); print(('PASS ' if ok else 'FAIL ')+name+('' if ok else '  -> '+str(detail)))
def url(host, cookies=()): return f'http://{host}:{PORT}/?'+urllib.parse.urlencode([('c',c) for c in cookies])
async def main():
    async with async_playwright() as p:
        ctx=await p.chromium.launch_persistent_context(tempfile.mkdtemp(), channel='chromium', headless=True, accept_downloads=True,
            args=[f'--disable-extensions-except={EXT}', f'--load-extension={EXT}'])
        sw=ctx.service_workers[0] if ctx.service_workers else await ctx.wait_for_event('serviceworker', timeout=20000)
        ext=sw.url.split('/')[2]
        cat=catalog(await sw.evaluate('chrome.i18n.getUILanguage()'))
        async def ev(js, arg=None): return await sw.evaluate("async(arg)=>{"+js+"}", arg)
        errors=[]
        page=await ctx.new_page()
        # two sites with two accounts each, saved through the real service worker
        for host,site in (('app.one.localhost','one.localhost'),('app.two.localhost','two.localhost')):
            await page.goto(url(host,['sid=alice; Path=/; HttpOnly','a=1; Path=/','b=1; Path=/','c=1; Path=/']))
            await ev("return (await L.saveCurrentAs(arg,'alice')).id", site)
            await ev("return (await L.newBlank(arg,'bob')).id", site)          # clear first, THEN log in as bob
            await page.goto(url(host,['sid=bob; Path=/; HttpOnly','a=1; Path=/','b=1; Path=/','c=1; Path=/']))
            await asyncio.sleep(1.5)                                           # let autosave capture bob
            await page.goto(f'http://{host}:{PORT}/')                          # plain URL: a reload must not re-send Set-Cookie
        # --- popup (opened as a normal page: the active tab is the popup itself, so "other sites" mode) ---
        pop=await ctx.new_page()
        pop.on('pageerror', lambda e: errors.append('popup: '+str(e)))
        pop.on('console', lambda m: errors.append('popup console: '+m.text) if m.type=='error' else None)
        await pop.goto(f'chrome-extension://{ext}/popup.html'); await asyncio.sleep(0.6)
        names=await pop.eval_on_selector_all('#main .row .name','els=>els.map(e=>e.textContent)')
        check('popup lists accounts of both sites from real storage', sorted(names)==['alice','alice','bob','bob'], names)
        secs=await pop.eval_on_selector_all('#main .sec span:first-child','els=>els.map(e=>e.textContent)')
        check('sites shown by registrable domain', sorted(secs)==['one.localhost','two.localhost'], secs)
        # click an account of another site -> real message to the service worker -> switch + open tab
        before=len(ctx.pages)
        await pop.evaluate("""()=>{const row=[...document.querySelectorAll('.row')].find(r=>r.closest('#others') && r.querySelector('.name').textContent==='alice' && r.parentElement.previousElementSibling.textContent.startsWith('two'));row.click()}""")
        await asyncio.sleep(1.5)
        two=[pg for pg in ctx.pages if 'two.localhost' in pg.url]
        check('clicking an account opens that site\'s tab through the real background router', len(two)>=1, [pg.url for pg in ctx.pages])
        if two:
            ck=await two[0].inner_text('#ck')
            check('that tab was loaded with alice\'s cookies (switch happened before the load)', 'sid=alice' in ck, ck)
        # --- toast + undo (real round trip) ---
        toast=await pop.evaluate("document.getElementById('toast').textContent")
        check('popup showed a switch toast with undo', tr(cat,'toastSwitched','alice') == toast.replace(tr(cat,'btnUndo'),''), toast)
        await pop.evaluate("document.querySelector('#toast button').click()"); await asyncio.sleep(1.2)
        sid=await ev("return (await chrome.cookies.getAll({domain:'two.localhost'})).find(c=>c.name==='sid').value")
        check('undo switched back to bob (real cookies)', sid=='bob', sid)
        # --- options page: real export (download), then import of the same file ---
        opt=await ctx.new_page()
        opt.on('pageerror', lambda e: errors.append('options: '+str(e)))
        await opt.goto(f'chrome-extension://{ext}/options.html'); await asyncio.sleep(0.5)
        usage=await opt.inner_text('#usage')
        check('options page reads real storage usage', usage.startswith(tr(cat,'optUsage',2,4,'@@').split('@@')[0]), usage)
        await opt.fill('#expPass','correct horse battery'); await opt.fill('#expPass2','correct horse battery')
        async with opt.expect_download() as dl: await opt.click('#export')
        d=await dl.value; path=os.path.join(tempfile.mkdtemp(),'b.json'); await d.save_as(path)
        raw=open(path).read()
        check('export is a real encrypted file (no cookie names in clear)', '"encrypted":true' in raw.replace(' ','') and 'alice' not in raw, raw[:120])
        await opt.set_input_files('#file', path); await opt.fill('#impPass','correct horse battery'); await opt.click('#preview'); await asyncio.sleep(2.5)
        msg=await opt.inner_text('#impMsg'); check('import preview validates the encrypted file', msg.startswith(tr(cat,'optFileValid',2,4)), msg)
        await opt.click('#doImport'); await asyncio.sleep(0.8)
        msg=await opt.inner_text('#impMsg'); check('import merges without duplicating identical accounts', msg==tr(cat,'optImported',0,4), msg)
        # --- discarded / unscriptable tab tolerated ---
        await ev("await L.setStorageSync('one.localhost', true); return 1")
        cp=await ctx.new_page(); await cp.goto('chrome://version')   # not scriptable, but not a site tab either
        r=await ev("const r=await chrome.storage.local.get('sites'); const ids=Object.keys(r.sites['one.localhost'].accounts); return await L.switchTo('one.localhost', ids[0])")
        check('switch with sync on is fine when other tabs are unscriptable', r.get('failed')==0, r)
        check('no JS errors on popup/options pages', not errors, errors)
        await ctx.close()
asyncio.run(main())
print('\n%d/%d checks passed'%(sum(RESULTS),len(RESULTS)))
