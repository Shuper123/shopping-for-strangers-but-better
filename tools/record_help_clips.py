"""Record the help clips on the made-up sample store at phone size and make small MP4s (needs Playwright and ffmpeg).
Usage: python3 tools/record_help_clips.py <site root> <work dir> <out dir> [clip names...]"""
import json, os, shutil, subprocess, sys, time, glob
from playwright.sync_api import sync_playwright
root, work, outdir, *only = sys.argv[1:]
sample = open(os.path.join(root, 'sample/sample-store.json')).read()
pos = {r[0]: (r[1], r[2]) for r in json.loads(sample)['codes']}
PORT = 8797
srv = subprocess.Popen([sys.executable, '-m', 'http.server', str(PORT), '--bind', '127.0.0.1', '--directory', root], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
RIPPLE = """
addEventListener('DOMContentLoaded', () => {
  const st = document.createElement('style');
  st.textContent = '.tapdot{position:fixed;width:44px;height:44px;margin:-22px 0 0 -22px;border-radius:50%;background:rgba(232,69,30,.35);border:3px solid rgba(232,69,30,.9);pointer-events:none;z-index:99;animation:tapdot .7s ease-out forwards}@keyframes tapdot{from{transform:scale(.4);opacity:1}to{transform:scale(1.3);opacity:0}}';
  document.head.append(st);
  window.__cap = t => { let c = document.getElementById('clipcap'); if (!c) { c = document.createElement('div'); c.id = 'clipcap'; c.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:100;padding:9px 12px;background:rgba(20,22,26,.94);color:#fff;font:600 14px/1.3 system-ui,sans-serif;pointer-events:none'; document.body.append(c); } c.textContent = t; };
  addEventListener('pointerdown', e => { const d = document.createElement('div'); d.className = 'tapdot'; d.style.left = e.clientX + 'px'; d.style.top = e.clientY + 'px'; document.body.append(d); setTimeout(() => d.remove(), 800); }, true);
});
"""
def session(p, name, prep, h=860):
    vdir = os.path.join(work, name); shutil.rmtree(vdir, ignore_errors=True); os.makedirs(vdir)
    b = p.chromium.launch()
    ctx = b.new_context(viewport={'width': 390, 'height': h}, device_scale_factor=1, record_video_dir=vdir, record_video_size={'width': 390, 'height': h})
    ctx.add_init_script(RIPPLE)
    pg = ctx.new_page(); t0 = time.time()
    pg.goto(f'http://127.0.0.1:{PORT}/index.html#maps'); pg.wait_for_timeout(400)
    pg.evaluate("() => { try { localStorage.setItem('sfs-welcomed', '1'); } catch (e) {} }")
    pg.evaluate('t => window.__sfs.importText(t, { to: "maps", sample: true })', sample)
    pg.wait_for_function('window.__sfs.state.store.id', timeout=30000)
    pg.wait_for_timeout(2800)
    pg.evaluate("() => { const d = document.querySelector('#dialog'); if (d) d.classList.remove('on'); }")
    prep(pg)
    pg.wait_for_timeout(500)
    ctx._skip = time.time() - t0
    return b, ctx, pg, vdir
def screen(pg, code=None, xy=None):
    x, y = xy if xy else pos[code]
    return pg.evaluate("([x, y]) => { const v = window.__sfs.state.view, r = document.querySelector('#cv').getBoundingClientRect(); return [r.left + x * v.s + v.tx, r.top + y * v.s + v.ty]; }", [x, y])
def cap(pg, t, wait=0):
    pg.evaluate('t => window.__cap(t)', t); pg.wait_for_timeout(wait)
def tap(pg, xy, wait=500):
    pg.mouse.move(*xy); pg.mouse.down(); pg.mouse.up(); pg.wait_for_timeout(wait)
def drag(pg, a, c, wait=600):
    pg.mouse.move(*a); pg.mouse.down(); pg.mouse.move(*c, steps=14); pg.mouse.up(); pg.wait_for_timeout(wait)
def click(pg, locator, wait=700):
    locator.scroll_into_view_if_needed(); pg.wait_for_timeout(300); locator.click(); pg.wait_for_timeout(wait)
def finish(b, ctx, pg, vdir, name):
    pg.wait_for_timeout(1000)
    skip = ctx._skip
    ctx.close(); b.close()
    vid = glob.glob(os.path.join(vdir, '*.webm'))[0]
    out = os.path.join(outdir, name + '.mp4')
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-ss', f'{skip:.2f}', '-i', vid, '-vf', 'fps=24,scale=360:-2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an', out], check=True)
    print(name, os.path.getsize(out) // 1024, 'KB')
def editor(pg, step):
    pg.evaluate("s => window.__sfs.openStore(window.__sfs.state.store.id, { tab: 'maps', step: s })", step); pg.wait_for_timeout(700)
    pg.evaluate("document.querySelector('#main') && (document.querySelector('#main').scrollTop = 0)"); pg.wait_for_timeout(300)
want = lambda n: not only or n in only

with sync_playwright() as p:
    if want('clip-codes'):
        def prep(pg):
            editor(pg, 'codes')
            pg.evaluate("() => { const m = window.__sfs.state.marks; m.codes = m.codes.filter(r => r.c !== 'A7'); m.review = ['A7']; window.__sfs.renderAll(); }")
        b, ctx, pg, vdir = session(p, 'clip-codes', prep)
        cap(pg, 'Red dots = aisle labels the app read. A7 has no dot: it was missed.', 2200)
        cap(pg, 'Tap Place A7, then tap the A7 label on the map.')
        click(pg, pg.get_by_role('button', name='Place A7'), 900)
        tap(pg, screen(pg, 'A7'), 1600)
        finish(b, ctx, pg, vdir, 'clip-codes')
    if want('clip-unlabeled'):
        def prep(pg):
            editor(pg, 'codes')
            pg.evaluate("() => { const m = window.__sfs.state.marks; m.codes = m.codes.filter(r => r.c !== 'B15'); m.review = []; window.__sfs.renderAll(); }")
        b, ctx, pg, vdir = session(p, 'clip-unlabeled', prep)
        cap(pg, 'A shelf with no red dot is an aisle the app never read.', 2000)
        cap(pg, 'Show it, then type its aisle number so its items can be routed.')
        click(pg, pg.get_by_role('button', name='Show them on the map'), 1300)
        click(pg, pg.get_by_role('button', name='One by one'), 1300)
        inp = pg.get_by_label('Aisle label for this shelf'); inp.scroll_into_view_if_needed(); inp.click(); pg.wait_for_timeout(300)
        inp.type('B15', delay=180); pg.wait_for_timeout(400)
        click(pg, pg.get_by_role('button', name='Add', exact=True), 1600)
        finish(b, ctx, pg, vdir, 'clip-unlabeled')
    if want('clip-backs'):
        def prep(pg): editor(pg, 'backs')
        b, ctx, pg, vdir = session(p, 'clip-backs', prep)
        cap(pg, 'C9 (gold) is on the outside wall, so it has no back side.', 2200)
        cap(pg, 'There is no C10 in this store: tap No C10.', 600)
        click(pg, pg.get_by_role('button', name='No C10', exact=True), 1500)
        cap(pg, 'D2 is a shelf of its own: tap Its own shelf, then box it in.', 1200)
        click(pg, pg.get_by_role('button', name='Its own shelf', exact=True), 900)
        drag(pg, screen(pg, xy=(1080, 150)), screen(pg, xy=(1640, 182)), 900)
        d = pg.locator('#dialog.on')
        if d.count(): click(pg, pg.locator('#dialog').get_by_role('button', name='Left end'), 1400)
        pg.wait_for_timeout(800)
        finish(b, ctx, pg, vdir, 'clip-backs')
    if want('clip-doors'):
        def prep(pg):
            editor(pg, 'doors')
            pg.evaluate("() => { window.__sfs.state.marks.doors = []; window.__sfs.renderAll(); }")
        b, ctx, pg, vdir = session(p, 'clip-doors', prep)
        cap(pg, 'Routes start and end at a door. Tap Mark doors, then each entrance.', 1500)
        click(pg, pg.get_by_role('button', name='Mark doors'), 700)
        tap(pg, screen(pg, xy=(700, 1520)), 1000); tap(pg, screen(pg, xy=(1900, 1520)), 1500)
        finish(b, ctx, pg, vdir, 'clip-doors')
    if want('clip-sections'):
        def prep(pg):
            editor(pg, 'sections')
            pg.evaluate("() => { for (const b of window.__sfs.state.marks.blocks) b.start = null; window.__sfs.state.sel.shown = null; window.__sfs.renderAll(); }")
            pg.wait_for_timeout(400); pg.evaluate("() => { window.__sfs.state.regrouped = null; window.__sfs.state.sel.shown = null; window.__sfs.renderAll(); }")
        b, ctx, pg, vdir = session(p, 'clip-sections', prep)
        cap(pg, 'Tap the end of the outlined shelves where section 1 is.', 1500)
        for k in range(3):
            click(pg, pg.locator('#panel .chips.big .chip').last if k == 1 else pg.locator('#panel .chips.big .chip').first, 1400)
        finish(b, ctx, pg, vdir, 'clip-sections')
    if want('clip-displays'):
        def prep(pg):
            editor(pg, 'displays')
            pg.evaluate("() => { const m = window.__sfs.state.marks; m.zones.cells = {}; m.lines = {}; window.__sfs.state.sel.zone = 'GR1'; window.__sfs.renderAll(); }")
        b, ctx, pg, vdir = session(p, 'clip-displays', prep)
        pg.evaluate("() => window.__sfs.centerOn(1000, 680, 0.16)"); pg.wait_for_timeout(500)
        cap(pg, 'GR1 and GR2 are different places. Pick GR1 and paint where it stands.', 1500)
        click(pg, pg.locator('#panel .chip', has_text='GR1').first, 700)   # picking a code turns on painting
        for y in (1000, 1040):
            drag(pg, screen(pg, xy=(1100, y)), screen(pg, xy=(1700, y)), 300)
        pg.wait_for_timeout(700)
        cap(pg, 'Then pick GR2 and paint its spot, here by the dairy coolers.', 1200)
        click(pg, pg.locator('#panel .chip', has_text='GR2').first, 600)
        for y in (250, 290):
            drag(pg, screen(pg, xy=(230, y)), screen(pg, xy=(1000, y)), 300)
        pg.wait_for_timeout(1400)
        finish(b, ctx, pg, vdir, 'clip-displays')
    if want('clip-shop'):
        def prep(pg):
            pg.evaluate("() => window.__sfs.openStore(window.__sfs.state.store.id, { tab: 'shop' })"); pg.wait_for_timeout(800)
        b, ctx, pg, vdir = session(p, 'clip-shop', prep)
        cap(pg, 'Add the order screenshots, find the route, then Got it item by item.', 900)
        click(pg, pg.get_by_role('button', name='Use the sample order'), 300)
        pg.wait_for_function("(() => { const o = window.__sfs.state.order; return !o.reading && o.items.length; })()", timeout=120000); pg.wait_for_timeout(900)
        click(pg, pg.get_by_role('button', name='Find the route').first, 300)
        pg.wait_for_function("(() => { const o = window.__sfs.state.order; return !o.busy && o.result; })()", timeout=120000)
        pg.evaluate("window.scrollTo(0, 0); document.querySelector('#main') && (document.querySelector('#main').scrollTop = 0)"); pg.wait_for_timeout(1600)
        for k in range(3): click(pg, pg.locator('#nextbar .gotit'), 1100)
        finish(b, ctx, pg, vdir, 'clip-shop')
    if want('clip-nothere'):
        def prep(pg):
            pg.evaluate("() => window.__sfs.openStore(window.__sfs.state.store.id, { tab: 'shop' })"); pg.wait_for_timeout(800)
            pg.get_by_role('button', name='Use the sample order').click()
            pg.wait_for_function("(() => { const o = window.__sfs.state.order; return !o.reading && o.items.length; })()", timeout=120000)
            pg.get_by_role('button', name='Find the route').first.click()
            pg.wait_for_function("(() => { const o = window.__sfs.state.order; return !o.busy && o.result; })()", timeout=120000)
        b, ctx, pg, vdir = session(p, 'clip-nothere', prep, h=900)
        cap(pg, 'Item not where the app said? Tell it where it really was.', 1200)
        click(pg, pg.get_by_label('More for stop 2'), 900)
        click(pg, pg.get_by_role('button', name='Not here?').first, 900)
        st = pg.evaluate("(() => { const s = window.__sfs.state.order.result.stops[1]; return [s.x, s.y]; })()")
        pg.evaluate("([x, y]) => window.__sfs.centerOn(x, y, window.__sfs.state.view.s)", st); pg.wait_for_timeout(600)
        tap(pg, screen(pg, xy=(st[0] + 140, st[1] - 30)), 1800)
        finish(b, ctx, pg, vdir, 'clip-nothere')
srv.terminate()
