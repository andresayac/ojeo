# Embedding a dashboard in another site

A published dashboard can be shown inside a page of another site, such as an intranet, a CRM or a customer portal, in a frame. It is a share link that names the sites that may show it. No other site can.

There are two kinds:

- **Embedded link.** Anyone who sees the site's page sees the dashboard, and can use its filters.
- **Signed link.** Each view needs a token that the site's server signs. The token can fix filters, so each person sees only their own figures. The link's address alone shows nothing.

## Making the link

In the dashboard, open **Share › Share by link**:

1. Check **Let other sites show it**.
2. List the sites that may show it, one per line.
3. For a portal, also check **Each view needs a token signed by the site's server**.
4. Click **Create link**.

The panel then shows the code for the site, and a signed link's secret. **Copy them right away: they are not shown again.**

**How to write a site.** Each site is its origin: the scheme, the host and the port, with no path.
- `https://intranet.example.com` allows that host.
- `https://*.example.com` allows every subdomain.
- Plain `http` is accepted only for `localhost` and `127.0.0.1`.

The browser enforces the list. The link's page and the dashboard's frame inside it both send a `Content-Security-Policy` whose `frame-ancestors` names only these sites.

**What it keeps from a share link.** In every other way it is a share link:
- It lasts 7, 30 or 90 days, or until it is revoked.
- An unsigned link may have a password.
- Its queries run with the permissions of the person who created it.
- The link list counts its visits.
- The activity log names the sites.
- An organization that turns share links off turns these off too.

## The code for the site

```html
<iframe src="https://dashboards.example.org/embed/sl_…" title="Sales" style="width:100%;border:0" height="600" loading="lazy"></iframe>
<script>
  addEventListener("message", function (e) {
    if (e.origin !== "https://dashboards.example.org" || !e.data || e.data.type !== "pt-embed-height") return;
    document.querySelectorAll("iframe").forEach(function (f) {
      if (f.contentWindow === e.source) f.style.height = e.data.height + "px";
    });
  });
</script>
```

The page in the frame tells the site its height (a `pt-embed-height` message) each time the height changes. The script sets the frame to that height. Without the script, the frame keeps the height in the code and scrolls.

**Options in the address.** At the end of the frame's address:

| Option | Effect |
| --- | --- |
| `title=0` | Hides the title, the line under it and the description. |
| `filters=0` | Hides the filters and the downloads. |
| `theme=light` or `theme=dark` | Chooses the theme. Left out, it follows the viewer's device. |
| `lang=en` or `lang=es` | Chooses the language of the interface. |
| Filter values, such as `period=last_7_days` or `channel=Web` | Opens the dashboard with those filters set, as in any link. |

## Signed views

A signed view's address ends with `#jwt=` and a token. The site's server signs the token for each page it serves, with the link's secret. The secret never goes into the page.

**The token.** It is a JWT signed with HS256 and the link's secret, with two claims:
- `params`: the filters it fixes, by name.
  - A list filter takes a text or a list of texts: `"customer": "acme"` or `"customer": ["acme", "acme-eu"]`.
  - A search filter takes a text.
  - A date range takes a preset (`"period": "last_7_days"`), or `"custom"` together with `"period.from"` and `"period.to"`.
- `exp`: when it stops working. It is required, and it can be at most a day ahead. Ten minutes is plenty for a page.

Node, with [jose](https://github.com/panva/jose):

```js
import { SignJWT } from "jose";

const secret = new TextEncoder().encode(process.env.DASHBOARD_EMBED_SECRET);
const token = await new SignJWT({ params: { customer: customerOf(user) } })
  .setProtectedHeader({ alg: "HS256" })
  .setExpirationTime("10m")
  .sign(secret);
const src = `${EMBED_URL}#jwt=${token}`;
```

Python, with [PyJWT](https://pyjwt.readthedocs.io):

```python
import os, time, jwt

token = jwt.encode(
    {"params": {"customer": customer_of(user)}, "exp": int(time.time()) + 600},
    os.environ["DASHBOARD_EMBED_SECRET"],
    algorithm="HS256",
)
src = f"{EMBED_URL}#jwt={token}"
```

**What the platform does with it:**
- It shows nothing without a valid token, at the embed address or the link's own. This covers a token that is missing, signed with another secret, expired, or good for longer than a day. The viewer is told to reload the site's page.
- Fixed filters are not offered to the viewer. A value the viewer sends for one does not count.
- A fixed list filter's choices are not given out. In that view, the data source that lists them returns no rows and cannot be downloaded, because it would list everyone's.
- A list filter's choices may follow another filter. If a fixed value is then not among its choices, the view is refused. It never shows every row.
- A click cannot set a parameter that a fixed filter fills.

**A fixed filter only restricts the data sources whose dataset reads it.** A source must have the filter in its parameters (for example `customer: '{{filters.customer}}'`) for the fixed value to limit its rows. A source that does not read the filter shows the same rows to everyone. Check every part of the page before you embed it for a portal.

**Changing the secret.** Create a new signed link, put its secret and address in the site, and revoke the old link.

## Limits

- The viewers' browsers must reach the platform. A site on the internet cannot show a platform on a private network address: browsers block it.
- An embedded view never uses a session, so it does not depend on cookies in the frame.
- Downloads (CSV, picture) and detail lists work inside the frame.
