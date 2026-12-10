// Live views the agent draws in its answers, for the scripted chats and the gallery: hosting
// plans side by side, each with a button that suggests a message through `agent.send()`, and a
// year's spending drawn from a data file its reply pinned, read with `embeds.json()`. They use
// only the names the agent's instructions give a view.

/** The view, as the agent writes it between the tags: what the frame runs. */
export const PLANS_VIEW = `<title>Hosting plans</title>
<style>
  .plans { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: 8px; }
  .plan { display: flex; flex-direction: column; gap: 4px; padding: 12px; border-radius: 14px; background: var(--color-kumo-elevated); border: 1px solid var(--color-kumo-line); }
  .plan h3 { margin: 0; font-size: 14px; font-weight: 600; }
  .price { font-size: 20px; font-weight: 600; }
  .note { color: var(--text-color-kumo-subtle); font-size: 12px; }
  .seats { height: 6px; border-radius: 3px; background: color-mix(in srgb, var(--color-kumo-line), transparent 30%); overflow: hidden; margin: 6px 0; }
  .seats span { display: block; height: 100%; background: var(--color-kumo-brand); border-radius: inherit; }
  .fits { color: var(--color-kumo-success); }
  button { margin-top: auto; border: 0; border-radius: 999px; padding: 7px 12px; background: var(--text-color-kumo-default); color: var(--color-kumo-base); font-weight: 500; cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--color-kumo-brand); outline-offset: 2px; }
</style>
<div class="plans">
  <div class="plan">
    <h3>Starter</h3>
    <div class="price">$0</div>
    <div class="note">Up to 5 people</div>
    <div class="seats"><span style="width: 100%"></span></div>
    <div class="note">Too small for 12</div>
    <button data-plan="Starter">Choose Starter</button>
  </div>
  <div class="plan">
    <h3>Team</h3>
    <div class="price">$48<span class="note"> / month</span></div>
    <div class="note">Up to 25 people</div>
    <div class="seats"><span style="width: 48%"></span></div>
    <div class="note fits">Fits 12, room to grow</div>
    <button data-plan="Team">Choose Team</button>
  </div>
  <div class="plan">
    <h3>Business</h3>
    <div class="price">$190<span class="note"> / month</span></div>
    <div class="note">Unlimited, with SSO</div>
    <div class="seats"><span style="width: 12%"></span></div>
    <div class="note">More than you need yet</div>
    <button data-plan="Business">Choose Business</button>
  </div>
</div>
<script type="module">
  for (const button of document.querySelectorAll("button[data-plan]")) {
    button.addEventListener("click", () => agent.send(\`Let's go with the \${button.dataset.plan} plan.\`));
  }
</script>`

/** The answer the view is drawn in, as the agent writes it. */
export const PLANS_ANSWER =
  'For a team of 12, **Team** is the one that fits. Here they are side by side:\n\n' +
  `<inline-html>\n${PLANS_VIEW}\n</inline-html>\n\n` +
  'Choose one and I’ll set the workspace up on it.'

/** The data file the spending view reads, at the address its reply pins it under. */
export const SPENDING_FILE = 'worktree://OUTPUTS/spending.json'
/** The blob the reply pinned that file as. */
export const SPENDING_OID = '5e'.repeat(20)
/** What the agent wrote into the file with `executeCode`, before the answer that draws it. */
export const SPENDING_JSON = new TextEncoder().encode(JSON.stringify({
  total: 85_300,
  months: [['Jan', 9_800], ['Feb', 10_400], ['Mar', 12_100], ['Apr', 14_900], ['May', 17_300], ['Jun', 20_800]],
}))

// A view that reads `file` with `embeds.json()`, as the agent's instructions show one.
const monthsView = (title: string, file: string) => `<title>${title}</title>
<style>
  .head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin: 0 0 8px; }
  .head h3 { margin: 0; font-size: 14px; font-weight: 600; }
  .head span { color: var(--text-color-kumo-subtle); font-size: 12px; }
  .month { display: grid; grid-template-columns: 2.5rem 1fr 4rem; align-items: center; gap: 8px; width: 100%; padding: 5px 6px; border: 0; border-radius: 8px; background: transparent; color: inherit; text-align: left; cursor: pointer; }
  .month:hover { background: var(--color-kumo-elevated); }
  .month:focus-visible { outline: 2px solid var(--color-kumo-brand); outline-offset: -2px; }
  .bar { height: 8px; border-radius: 4px; overflow: hidden; background: color-mix(in srgb, var(--color-kumo-line), transparent 30%); }
  .bar span { display: block; height: 100%; border-radius: inherit; background: var(--color-kumo-brand); }
  .amount { text-align: right; font-variant-numeric: tabular-nums; color: var(--text-color-kumo-subtle); }
</style>
<div class="head"><h3>${title}</h3><span id="total"></span></div>
<div id="months"></div>
<script type="module">
  const { total, months } = await embeds.json("${file}");
  document.getElementById("total").textContent = \`Total: $\${total.toLocaleString("en")}\`;
  const most = Math.max(...months.map(([, amount]) => amount));
  const list = document.getElementById("months");
  for (const [month, amount] of months) {
    const row = list.appendChild(document.createElement("button"));
    row.className = "month";
    row.append(month);
    row.appendChild(document.createElement("span")).className = "bar";
    row.lastChild.appendChild(document.createElement("span")).style.width = \`\${Math.round(amount / most * 100)}%\`;
    const figure = row.appendChild(document.createElement("span"));
    figure.className = "amount";
    figure.textContent = \`$\${amount.toLocaleString("en")}\`;
    row.onclick = () => agent.send(\`What did we spend the most on in \${month}?\`);
  }
</script>`

/** An answer whose view draws a data file its reply pinned, which it also links to. */
export const SPENDING_ANSWER =
  'Spending rose every month, and June was more than twice January. From the figures in ' +
  `[spending.json](${SPENDING_FILE}):\n\n` +
  `<inline-html>\n${monthsView('Spending by month', SPENDING_FILE)}\n</inline-html>\n\n` +
  'Choose a month and I’ll break it down.'

/** An answer whose view asks for a file its reply did not pin, which is refused. */
export const UNPINNED_ANSWER =
  `Here is the budget against it:\n\n<inline-html>\n${monthsView('Budget by month', 'worktree://OUTPUTS/budget.json')}\n</inline-html>`
