// Rigged Wheel Decider — subscription check (Cloudflare Worker)
//
// The website calls this to ask "is this person a paying subscriber?"
// It asks Stripe directly, so access ends automatically when someone cancels.
//
// Needs one secret in Cloudflare: STRIPE_KEY  (a Stripe *restricted*, read-only key
// with Read access to: Customers, Subscriptions, Checkout Sessions).
// Optional plain variable: COMP_EMAILS — comma-separated emails that get free access.
//
// Counts as access: an active subscription OR a paid one-time "lifetime" checkout.
// POST /verify  { "email": "..." }        -> { active: true/false, email }
// POST /verify  { "session_id": "cs_..." } -> { active: true/false, email }

const ALLOWED_ORIGINS = [
  "https://wheelrigger.com",
  "https://www.wheelrigger.com",
  "https://oferaltman11-spec.github.io",
];

// Subscription states that still count as "paying".
// past_due = card failed but Stripe is still retrying; we keep them in until Stripe gives up.
const ACTIVE_STATES = new Set(["active", "trialing", "past_due"]);

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });

    const reply = (body, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { ...cors, "Content-Type": "application/json" },
      });

    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/verify") {
      return reply({ error: "not_found" }, 404);
    }
    if (!env.STRIPE_KEY) return reply({ error: "server_not_configured" }, 500);

    let body;
    try {
      body = await request.json();
    } catch {
      return reply({ error: "bad_request" }, 400);
    }

    const stripe = (path) =>
      fetch("https://api.stripe.com/v1/" + path, {
        headers: { Authorization: "Bearer " + env.STRIPE_KEY },
      }).then((r) => r.json());

    try {
      // Case 1: just paid — Stripe sent them back with ?session_id=cs_...
      if (typeof body.session_id === "string" && /^cs_[A-Za-z0-9_]+$/.test(body.session_id)) {
        const s = await stripe("checkout/sessions/" + body.session_id + "?expand[]=subscription");
        if (s.error) return reply({ active: false });
        const email = (s.customer_details && s.customer_details.email) || s.customer_email || null;
        const subActive = s.subscription && ACTIVE_STATES.has(s.subscription.status);
        const paid = s.status === "complete" && (s.payment_status === "paid" || subActive);
        return reply({ active: Boolean(paid), email });
      }

      // Case 2: returning customer types the email they paid with
      if (typeof body.email === "string") {
        const raw = body.email.trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) || raw.length > 254) {
          return reply({ active: false, error: "invalid_email" });
        }
        // Free access list: Cloudflare variable COMP_EMAILS, comma-separated (owner, friends, testers).
        const comp = String(env.COMP_EMAILS || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
        if (comp.includes(raw.toLowerCase())) return reply({ active: true, email: raw.toLowerCase() });

        // Stripe matches email exactly, so try as typed and lowercased.
        const variants = [...new Set([raw, raw.toLowerCase()])];
        for (const email of variants) {
          const customers = await stripe("customers?limit=10&email=" + encodeURIComponent(email));
          for (const c of (customers.data || [])) {
            const subs = await stripe("subscriptions?status=all&limit=20&customer=" + c.id);
            if ((subs.data || []).some((sub) => ACTIVE_STATES.has(sub.status))) {
              return reply({ active: true, email: raw.toLowerCase() });
            }
          }
          // Lifetime (one-time) purchase: a completed, paid checkout in "payment" mode.
          const sessions = await stripe("checkout/sessions?limit=20&status=complete&customer_details[email]=" + encodeURIComponent(email));
          if ((sessions.data || []).some((s) => s.mode === "payment" && s.payment_status === "paid")) {
            return reply({ active: true, email: raw.toLowerCase(), lifetime: true });
          }
        }
        return reply({ active: false });
      }

      return reply({ error: "bad_request" }, 400);
    } catch (e) {
      return reply({ error: "stripe_unreachable" }, 502);
    }
  },
};
