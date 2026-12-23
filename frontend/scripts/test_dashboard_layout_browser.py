"""Measure the built Dashboard against wide synthetic names, without live APIs."""
import argparse
from copy import deepcopy
import json
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright

from preview_demo import FIXTURES, make_server


ACCOUNT = "DEMO Platform International Retirement Account (Investment ISA)"
SECOND_ACCOUNT = "DEMO Trading"
FUND = "DEMO Global Technology and International Cyber Security Equity UCITS ETF"
TOKEN = "DEMOUnbrokenLongInvestmentDisplayNameForResponsivePortfolioVerification"
WARNING = "Some account values were carried forward."


def dashboard_fixtures():
    fixtures = deepcopy(FIXTURES)
    summary = fixtures["/api/portfolio/summary"]
    positions = [
        (FUND, 180_000), (TOKEN, 145_000), ("DEMO World Equity ETF", 125_000),
        ("DEMO Government Bond Fund", 100_000), ("DEMO UK Equity Fund", 90_000),
        ("DEMO Emerging Markets Fund", 60_000),
    ]
    invested = sum(value for _, value in positions)
    summary.update(
        total_value_gbp=800_000, invested_value_gbp=invested,
        cash_value_gbp=800_000 - invested, position_count=len(positions),
        by_account={ACCOUNT: 550_000, SECOND_ACCOUNT: 250_000},
        allocation=[dict(label=name, value_gbp=value, weight_pct=100 * value / invested,
                         drift_pct=None) for name, value in positions],
    )
    summary["scope"] = dict(summary["scope"], account_name=None, valuation_dates=[
        dict(account_name=ACCOUNT, date="2026-08-31"),
        dict(account_name=SECOND_ACCOUNT, date="2026-09-01"),
    ], warnings=["Account valuation dates differ; older snapshots are carried forward."])
    confidence = fixtures["/api/portfolio/data-confidence"]
    confidence.update(scope=summary["scope"], snapshots=[
        dict(account_name=row["account_name"], date=row["date"], age_days=age)
        for age, row in zip((29, 28), summary["scope"]["valuation_dates"])
    ], classification={"asset_class": dict(holding_count=len(positions), classified_value_pct=100)})
    attribution = fixtures["/api/portfolio/attribution"]
    attribution.update(
        opening_value_gbp=798_750, closing_value_gbp=800_000,
        top_contributors=[dict(instrument_id=1, identifier="DEMO-GLOBAL-01", account_name=ACCOUNT,
                               security_name=FUND, estimated_market_movement_gbp=750)],
        notes=["Some account valuations are carried forward at these boundaries; synthetic fixture."],
    )
    return fixtures


LAYOUT = """() => {
  const allocation = document.querySelector('#allocation-brief-title').closest('section');
  const accounts = document.querySelector('[aria-label="Account breakdown"]');
  const attribution = document.querySelector('#attribution-title').closest('section');
  const failures = [];
  const box = el => el.getBoundingClientRect();
  function fits(child, parent, label) {
    if (child.left < parent.left - 1 || child.right > parent.right + 1) {
      failures.push(`${label}: ${Math.round(child.left)}..${Math.round(child.right)} outside ${Math.round(parent.left)}..${Math.round(parent.right)}`);
    }
  }
  for (const [label, section] of Object.entries({allocation, accounts, attribution})) {
    const bounds = box(section);
    fits(bounds, {left: 0, right: innerWidth}, label);
    for (const el of section.querySelectorAll('table, a, h2')) fits(box(el), bounds, label + ' ' + el.tagName);
    for (const text of section.querySelectorAll('th, td, td span, a span, a p, li')) {
      for (const node of text.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) {
          fits(r, box(text), label + ' text ' + node.textContent.slice(0, 34));
        }
      }
    }
  }
  const a = box(allocation), b = box(accounts);
  const stacked = b.top >= a.bottom - 1;
  if (!stacked && box(allocation.querySelector('table')).right >= b.left) {
    failures.push('allocation crosses the account panel');
  }
  const mover = attribution.querySelector('ul a');
  if (mover && box(mover.firstElementChild).right > box(mover.lastElementChild).left) {
    failures.push('mover description collides with its amount');
  }
  if (document.documentElement.scrollWidth > innerWidth) {
    const outside = [...document.body.querySelectorAll('*')].filter(el => box(el).right > innerWidth + 1);
    failures.push(`horizontal page scroll (${document.documentElement.scrollWidth}px): ${outside.slice(0, 5).map(el => el.tagName + ' ' + el.textContent.slice(0, 30)).join(', ')}`);
  }
  return {failures: [...new Set(failures)], stacked, width: innerWidth};
}"""


def check(browser, base, width, out):
    touch = width <= 390
    page = browser.new_page(viewport={"width": width, "height": 860}, has_touch=touch,
                            reduced_motion="reduce")
    page.set_default_timeout(7000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("response", lambda response: errors.append(f"{response.status} {response.url}")
            if response.status >= 400 else None)

    def isolate(route):
        if route.request.method == "GET" and route.request.url.startswith(base + "/"):
            route.continue_()
        elif route.request.url.startswith("https://fonts.googleapis.com/"):
            route.fulfill(status=200, content_type="text/css", body="")
        else:
            errors.append("blocked " + route.request.url)
            route.abort()

    page.route("**/*", isolate)
    try:
        page.goto(base + "/")
        expect(page.get_by_role("heading", name="Portfolio overview")).to_be_visible()
        allocation = page.get_by_role("region", name="Allocation (ex-cash)")
        accounts = page.get_by_role("region", name="Account breakdown")
        expect(allocation.get_by_role("cell", name="£180,000")).to_be_visible()
        expect(allocation.get_by_text(TOKEN, exact=True)).to_be_visible()
        expect(accounts.get_by_text("31 Aug 2026", exact=True)).to_be_visible()
        expect(accounts.get_by_role("cell", name="£550,000")).to_be_visible()
        expect(page.get_by_text(WARNING, exact=True)).to_be_visible()
        expect(page.get_by_text("100% classified", exact=True)).to_be_visible()
        result = page.evaluate(LAYOUT)
        if width <= 390 and not result["stacked"]:
            result["failures"].append("breakdowns should stack on a phone")
        if width >= 1297 and result["stacked"]:
            result["failures"].append("breakdowns no longer sit side by side on desktop")
        if out and width in (390, 1297):
            page.screenshot(path=str(out / f"dashboard-{width}.png"), full_page=True)
        if not result["failures"] and width in (390, 1297):
            link = allocation.get_by_role("link", name="Full allocation")
            if touch:
                link.tap()
            else:
                link.focus()
                link.press("Enter")
            expect(page).to_have_url(base + "/portfolio?account=all&period=ALL&tab=allocation")
            expect(page.get_by_role("tab", name="Allocation", selected=True)).to_be_visible()
            expect(page.get_by_role("heading", name="Allocation & concentration")).to_be_visible()
        result["failures"].extend(errors)
        return result
    finally:
        page.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", type=Path, required=True)
    parser.add_argument("--out", type=Path)
    parser.add_argument("--serve", type=int, metavar="PORT")
    args = parser.parse_args()
    if not (args.dist / "index.html").is_file():
        parser.error("Build into an isolated directory first.")
    if args.out:
        args.out.mkdir(parents=True, exist_ok=True)
    with make_server(args.dist, args.serve or 0, fixtures=dashboard_fixtures()) as server:
        base = f"http://127.0.0.1:{server.server_port}"
        if args.serve is not None:
            print(f"Dashboard preview (synthetic, read-only): {base}", flush=True)
            server.serve_forever()
            return
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with sync_playwright() as p:
                browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True)
                results = [check(browser, base, width, args.out)
                           for width in (320, 390, 768, 1024, 1279, 1280, 1297, 1440, 1920)]
                browser.close()
        finally:
            server.shutdown()
            thread.join(timeout=5)
    print(json.dumps(results, indent=2))
    if any(result["failures"] for result in results):
        raise SystemExit("Dashboard layout check failed")


if __name__ == "__main__":
    main()