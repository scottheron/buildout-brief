import { useEffect, useRef, useState } from 'react';
import {
  STRIPE_PAYMENT_LINK,
  FREE_SAMPLE_FORM_ENDPOINT,
  SITE_DOMAIN,
  CONTACT_EMAIL,
  SAMPLE_CSV_URL,
  SAMPLE_CSV_FILENAME,
  isStripeConfigured,
} from './config.js';
import PermitMapSection from './PermitMapSection.jsx';

// Five real City of Austin commercial building permits from the sample past issue
// (week of Nov 16-22, 2026), taken directly from public/austin-commercial-permits-sample.csv.
const SAMPLE_ROWS = [
  {
    date: 'Nov 20, 2026',
    iso: '2026-11-20',
    address: '504 Industrial Blvd',
    zip: '78745',
    scope: 'Change of Use: Warehouse to Indoor Sports & Recreation',
    size: '3,779 SF',
    valuation: '$2,300,000',
    contractor: 'Miars Construction',
    contact: 'Johhny Miars',
    phone: '(512) 844-5889',
  },
  {
    date: 'Nov 18, 2026',
    iso: '2026-11-18',
    address: '8602 FM 969 Rd Bldg 3',
    zip: '78724',
    scope: 'New AutoZone Retail Store',
    size: '7,381 SF',
    valuation: '$775,000',
    contractor: 'Hanna Design Group Inc',
    contact: 'Robert Perry',
    phone: '(847) 719-0372',
  },
  {
    date: "Nov 19, 2026",
    iso: "2026-11-19",
    address: "1611 W 5th St Unit 105",
    zip: "78703",
    scope: "Restaurant Interior Build-Out for New Tenant",
    size: "5,335 SF",
    valuation: "Not listed",
    contractor: "Limitless Construction, LLC",
    contact: "Wayne La Mothe",
    phone: "(832) 551-9464",
  },
  {
    date: "Nov 18, 2026",
    iso: "2026-11-18",
    address: "415 Colorado St Unit 1301",
    zip: "78701",
    scope: "Office Finish-Out: Suite 1301",
    size: "7,589 SF",
    valuation: "Not listed",
    contractor: "Harvey-Cleary Builders",
    contact: "James Harvey",
    phone: "(512) 928-9300",
  },
  {
    date: "Nov 16, 2026",
    iso: "2026-11-16",
    address: "1803 S 1st St",
    zip: "78704",
    scope: "Retail Store Interior Remodel",
    size: "3,736 SF",
    valuation: "Not listed",
    contractor: "August Construction Solutions, Inc.",
    contact: "Michael Lovino",
    phone: "(919) 839-6136",
  },
];

const WHY = [
  {
    icon: 'filter',
    title: 'Noise removed',
    text: 'We strip out routine residential permits, minor panel swaps, and plumbing repairs so you only see real commercial openings and expansions.',
  },
  {
    icon: 'sheet',
    title: 'Ready for your CRM',
    text: 'Clean CSV with address, ZIP, scope summary, valuation/sq. ft., general contractor, contact name, phone number, and applicant—no messy government spreadsheets.',
  },
  {
    icon: 'bolt',
    title: 'First-mover advantage',
    text: "Reach new tenants while they're actively booking signage, cabling, cleaning, and insurance—weeks before they show up on Google Maps.",
  },
];

const PRICING_FEATURES = [
  'Full weekly Austin commercial build-out CSV every Monday at 7 AM CT',
  'Plain-English highlights of the top 10 highest-value projects',
  'Cancel anytime in 1 click',
];

const FAQ = [
  {
    q: 'Where does the data come from?',
    a: 'Official City of Austin commercial construction permit filings, refreshed and filtered weekly.',
  },
  {
    q: 'How is it delivered?',
    a: 'Straight to your inbox every Monday at 7:00 AM CT as a clean summary email with a ready-to-import CSV attached.',
  },
  {
    q: 'Can I cancel anytime?',
    a: 'Yes—one-click self-serve cancellation via Stripe, no contracts or phone calls.',
  },
];

const BUYERS = ['Sign Shops', 'Commercial Cleaners', 'IT & Security Cabling', 'Commercial Insurance', 'POS & Furniture Vendors'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function Icon({ name, size = 22 }) {
  const common = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
  switch (name) {
    case 'check':
      return <svg {...common}><path d="M20 6 9 17l-5-5" /></svg>;
    case 'download':
      return <svg {...common}><path d="M12 3v12" /><path d="m7 10 5 5 5-5" /><path d="M5 21h14" /></svg>;
    case 'filter':
      return <svg {...common}><path d="M3 5h18l-7 8v6l-4 2v-8z" /></svg>;
    case 'sheet':
      return <svg {...common}><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 10h18M9 10v10M3 15h18" /></svg>;
    case 'bolt':
      return <svg {...common}><path d="M13 2 4 14h7l-1 8 9-12h-7z" /></svg>;
    case 'shield':
      return <svg {...common}><path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z" /><path d="m9 12 2 2 4-4" /></svg>;
    case 'plus':
      return <svg {...common}><path d="M12 5v14M5 12h14" /></svg>;
    case 'close':
      return <svg {...common}><path d="M18 6 6 18M6 6l12 12" /></svg>;
    case 'arrow':
      return <svg {...common}><path d="M5 12h14M13 6l6 6-6 6" /></svg>;
    default:
      return null;
  }
}

function Logo() {
  return (
    <a className="brand" href="#top">
      <svg className="brand-mark" width="34" height="34" viewBox="0 0 64 64" aria-hidden="true">
        <rect width="64" height="64" rx="14" fill="#0F172A" />
        <path d="M16 48V16h16a8 8 0 0 1 2 15.8A8.5 8.5 0 0 1 33 48z" fill="none" stroke="#10B981" strokeWidth="5" strokeLinejoin="round" />
        <rect x="42" y="40" width="10" height="8" rx="2" fill="#F59E0B" />
      </svg>
      <span className="brand-name">BuildOut Brief</span>
      <span className="brand-badge">Austin</span>
    </a>
  );
}

function Nav({ onJoin }) {
  const [open, setOpen] = useState(false);
  const links = [
    ['#sample', 'Sample Past Issue'],
    ['#why', 'Why BuildOut'],
    ['#pricing', 'Pricing'],
    ['#faq', 'FAQ'],
  ];
  return (
    <header className="nav" id="top">
      <div className="container nav-inner">
        <Logo />
        <nav className={`nav-links${open ? ' is-open' : ''}`} aria-label="Primary">
          {links.map(([href, label]) => (
            <a key={href} href={href} onClick={() => setOpen(false)}>{label}</a>
          ))}
          <button type="button" className="btn btn-primary nav-cta-mobile" onClick={() => { setOpen(false); onJoin(); }}>
            Start Founding Membership
          </button>
        </nav>
        <div className="nav-actions">
          <button type="button" className="btn btn-primary nav-cta" onClick={onJoin}>
            Start Founding Membership
          </button>
          <button
            type="button"
            className="nav-toggle"
            aria-expanded={open}
            aria-label={open ? 'Close menu' : 'Open menu'}
            onClick={() => setOpen((v) => !v)}
          >
            <span /><span /><span />
          </button>
        </div>
      </div>
    </header>
  );
}

function Hero({ onJoin }) {
  return (
    <section className="hero">
      <div className="hero-grid-bg" aria-hidden="true" />
      <div className="container hero-inner">
        <p className="eyebrow"><span className="dot" aria-hidden="true" />Austin, TX • Updated Every Monday at 7:00 AM CT</p>
        <h1>Spot every new Austin restaurant, office, and retail build-out <span className="accent">60 days before they open.</span></h1>
        <p className="subhead">
          Austin's high-value tenant finish-outs, change-of-use remodels, and new commercial builds, with GC contact names and phone numbers where the City lists them—in a clean CSV + executive summary every Monday.
        </p>
        <div className="hero-ctas">
          <button type="button" className="btn btn-primary btn-lg" onClick={onJoin} data-testid="hero-cta">
            Start Founding Membership — $49/mo
          </button>
          <a className="btn btn-ghost btn-lg" href="#sample">View Sample Past Issue ↓</a>
        </div>
        <ul className="trust-strip" aria-label="Data trust signals">
          <li><span className="trust-k">Source</span><span className="trust-v">Official City of Austin Open Data</span></li>
          <li><span className="trust-k">Filter</span><span className="trust-v">Filtered Commercial Permits</span></li>
          <li><span className="trust-k">Delivery</span><span className="trust-v">Monday 7 AM CT CSV + Brief</span></li>
        </ul>
      </div>
    </section>
  );
}

function SampleForm() {
  const [email, setEmail] = useState('');
  const [status, setStatus] = useState('idle'); // idle | sending | done | error
  const [message, setMessage] = useState('');

  async function onSubmit(e) {
    e.preventDefault();
    const value = email.trim();
    if (!EMAIL_RE.test(value)) {
      setStatus('invalid');
      setMessage('Please enter a valid email address.');
      return;
    }
    if (FREE_SAMPLE_FORM_ENDPOINT) {
      setStatus('sending');
      try {
        const isButtondown = /buttondown\.com/i.test(FREE_SAMPLE_FORM_ENDPOINT);
        const res = await fetch(FREE_SAMPLE_FORM_ENDPOINT, {
          method: 'POST',
          mode: isButtondown ? 'no-cors' : 'cors',
          headers: isButtondown
            ? { 'Content-Type': 'application/x-www-form-urlencoded' }
            : { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: isButtondown
            ? new URLSearchParams({ email: value }).toString()
            : JSON.stringify({ email: value, source: 'free-sample' }),
        });
        if (!res.ok && res.type !== 'opaque') throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        setStatus('error');
        setMessage(`Something went wrong sending your request. Please try again or email ${CONTACT_EMAIL}.`);
        return;
      }
    }
    setStatus('done');
    setMessage(`You're on the list! We'll send 5 free sample leads to ${value} every Monday at 7:00 AM CT.`);
  }

  if (status === 'done') {
    return (
      <div className="form-confirm" role="status" aria-live="polite" data-testid="sample-confirm">
        <span className="confirm-icon"><Icon name="check" size={18} /></span>
        <div>
          <strong>You're on the list!</strong>
          <p>{message.replace("You're on the list! ", '')}</p>
        </div>
      </div>
    );
  }

  return (
    <form className="sample-form" onSubmit={onSubmit} noValidate>
      <label htmlFor="sample-email" className="sample-form-label">Get 5 free sample leads every Monday</label>
      <div className="sample-form-row">
        <input
          id="sample-email"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          placeholder="you@yourcompany.com"
          value={email}
          aria-invalid={status === 'invalid'}
          aria-describedby="sample-email-msg"
          onChange={(e) => { setEmail(e.target.value); if (status !== 'idle') setStatus('idle'); }}
        />
        <button type="submit" className="btn btn-emerald" disabled={status === 'sending'}>
          {status === 'sending' ? 'Sending…' : 'Send Me Free Leads'}
        </button>
      </div>
      <p id="sample-email-msg" className={`form-msg${status === 'invalid' || status === 'error' ? ' is-error' : ''}`} role={status === 'invalid' || status === 'error' ? 'alert' : undefined}>
        {message || 'No credit card required. Unsubscribe anytime.'}
      </p>
    </form>
  );
}

function Sample() {
  return (
    <section className="section section-sample" id="sample">
      <div className="container">
        <div className="buyer-strip" data-testid="buyer-strip">
          <strong>Built for Austin B2B teams:</strong>{' '}
          {BUYERS.map((b, i) => (
            <span key={b}>{b}{i < BUYERS.length - 1 ? <span className="sep" aria-hidden="true"> • </span> : null}</span>
          ))}
        </div>
        <div className="section-head">
          <p className="kicker">Sample Past Issue</p>
          <h2>Sample Past Issue — <span className="nowrap">Week of Nov 16–22, 2026</span></h2>
          <p className="section-sub">
            A full past weekly issue: 27 real Austin commercial permits issued Nov 16–22, 2026, from the City of Austin Open Data portal, filtered to commercial build-outs, change-of-use, and new commercial builds.
          </p>
        </div>

        <div className="table-card">
          <div className="table-card-head">
            <div className="table-title">
              <span className="live-pill"><span className="dot" aria-hidden="true" />Sample Past Issue</span>
              <span>Week of Nov 16–22, 2026</span>
            </div>
            <span className="table-meta mono">5 of 27 permits shown</span>
          </div>
          <div className="table-scroll" tabIndex={0} role="region" aria-label="Sample past issue permits table (scroll horizontally on small screens)">
            <table className="sample-table" data-testid="sample-table">
              <thead>
                <tr>
                  <th scope="col">Issued Date</th>
                  <th scope="col">Address &amp; ZIP</th>
                  <th scope="col">Project Type / Scope</th>
                  <th scope="col">Est. Valuation / Size</th>
                  <th scope="col">Contractor &amp; Contact</th>
                </tr>
              </thead>
              <tbody>
                {SAMPLE_ROWS.map((r) => (
                  <tr key={r.address}>
                    <td className="mono nowrap"><time dateTime={r.iso}>{r.date}</time></td>
                    <td>
                      <span className="addr">{r.address}</span> <span className="zip mono">({r.zip})</span>
                    </td>
                    <td>{r.scope}</td>
                    <td className="nowrap">
                      <span className={r.valuation === "Not listed" ? "val mono is-missing" : "val mono"}>{r.valuation || "Not listed"}</span>
                      <span className="size mono">{r.size}</span>
                    </td>
                    <td>
                      <span className="addr">{r.contractor}</span>
                      <span className="size">{r.contact}</span>
                      <span className="size mono nowrap">{r.phone}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="sample-actions">
          <div className="download-box">
            <a className="btn btn-dark" href={SAMPLE_CSV_URL} download={SAMPLE_CSV_FILENAME} data-testid="download-csv">
              <Icon name="download" size={18} /> Download Free Sample CSV
            </a>
            <p className="hint sample-coverage" data-testid="sample-coverage">Sample Past Issue · Week of Nov 16–22, 2026 · 27 permits</p>
            <p className="hint mono">{SAMPLE_CSV_FILENAME}</p>
          </div>
          <SampleForm />
        </div>
      </div>
    </section>
  );
}

function Why() {
  return (
    <section className="section section-why" id="why">
      <div className="container">
        <div className="section-head">
          <p className="kicker">Why BuildOut</p>
          <h2>Why Pay $49/mo Instead of Searching City Portals?</h2>
        </div>
        <div className="cards">
          {WHY.map((c) => (
            <article className="card" key={c.title}>
              <span className="card-icon"><Icon name={c.icon} /></span>
              <h3>{c.title}</h3>
              <p>{c.text}</p>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}

function Pricing({ onJoin }) {
  return (
    <section className="section section-pricing" id="pricing">
      <div className="container">
        <div className="section-head">
          <p className="kicker">Pricing</p>
          <h2>One simple plan. Founding rate locked for life.</h2>
        </div>
        <div className="price-card" data-testid="price-card">
          <span className="price-ribbon">Founding Member</span>
          <h3 className="price-title">Founding Member — <span className="mono">$49</span>/month</h3>
          <p className="price-note">Locks in for life; regular price <s>$79/mo</s> after first 25 subscribers.</p>
          <div className="price-amount">
            <span className="price-currency">$</span><span className="price-num mono">49</span><span className="price-per">/month</span>
          </div>
          <ul className="checklist">
            {PRICING_FEATURES.map((f) => (
              <li key={f}><span className="check"><Icon name="check" size={14} /></span>{f}</li>
            ))}
          </ul>
          <p className="guarantee" data-testid="guarantee">
            <Icon name="shield" size={20} />
            <span><strong>First-issue 100% money-back guarantee</strong> — if your first Monday brief doesn't surface relevant leads, reply once for a full refund.</span>
          </p>
          <button type="button" className="btn btn-primary btn-lg btn-block" onClick={onJoin} data-testid="pricing-cta">
            Lock In $49/mo Founding Rate
          </button>
          <p className="price-foot">Secure checkout via Stripe • Cancel anytime</p>
        </div>
      </div>
    </section>
  );
}

function FaqItem({ item, index, open, onToggle }) {
  const id = `faq-${index}`;
  return (
    <div className={`faq-item${open ? ' is-open' : ''}`}>
      <h3>
        <button type="button" className="faq-q" aria-expanded={open} aria-controls={`${id}-panel`} id={`${id}-btn`} onClick={onToggle}>
          <span>{item.q}</span>
          <span className="faq-icon"><Icon name="plus" size={18} /></span>
        </button>
      </h3>
      <div className="faq-a" id={`${id}-panel`} role="region" aria-labelledby={`${id}-btn`} hidden={!open}>
        <p>{item.a}</p>
      </div>
    </div>
  );
}

function Faq() {
  const [open, setOpen] = useState(0);
  return (
    <section className="section section-faq" id="faq">
      <div className="container container-narrow">
        <div className="section-head">
          <p className="kicker">FAQ</p>
          <h2>Frequently asked questions</h2>
        </div>
        <div className="faq-list">
          {FAQ.map((item, i) => (
            <FaqItem key={item.q} item={item} index={i} open={open === i} onToggle={() => setOpen(open === i ? -1 : i)} />
          ))}
        </div>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="footer">
      <div className="container footer-inner">
        <div className="footer-brand">
          <Logo />
          <p>Weekly filtered Austin commercial build-out leads for B2B vendors.</p>
        </div>
        <nav className="footer-links" aria-label="Footer">
          <a href="#sample">Sample Past Issue</a>
          <a href="#why">Why BuildOut</a>
          <a href="#pricing">Pricing</a>
          <a href="#faq">FAQ</a>
          <a href="/austin-commercial-permits/">Austin Permits Guide</a>
          <a href="/top-3-build-outs/">Top 3 This Week</a>
          <a href="/weekly/">Free Archive</a>
        </nav>
        <div className="footer-meta">
          <a className="mono" href={`https://${SITE_DOMAIN}`}>{SITE_DOMAIN}</a>
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
          <p>© {new Date().getFullYear()} BuildOut Brief: Austin. Data: City of Austin Open Data.</p>
        </div>
      </div>
    </footer>
  );
}

function JoinModal({ open, onClose }) {
  const [email, setEmail] = useState('');
  const [state, setState] = useState('idle');
  const [msg, setMsg] = useState('');
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const configured = isStripeConfigured();

  useEffect(() => {
    if (!open) return undefined;
    const prev = document.activeElement;
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'Tab' && dialogRef.current) {
        const f = dialogRef.current.querySelectorAll('button, a[href], input, [tabindex]:not([tabindex="-1"])');
        if (!f.length) return;
        const first = f[0];
        const last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    document.body.classList.add('modal-open');
    setTimeout(() => closeRef.current && closeRef.current.focus(), 0);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.classList.remove('modal-open');
      if (prev && prev.focus) prev.focus();
    };
  }, [open, onClose]);

  useEffect(() => {
    if (open) { setState('idle'); setMsg(''); setEmail(''); }
  }, [open]);

  if (!open) return null;

  async function reserve(e) {
    e.preventDefault();
    const value = email.trim();
    if (!EMAIL_RE.test(value)) {
      setState('invalid');
      setMsg('Please enter a valid email address.');
      return;
    }
    if (FREE_SAMPLE_FORM_ENDPOINT) {
      try {
        const isButtondown = /buttondown\.com/i.test(FREE_SAMPLE_FORM_ENDPOINT);
        await fetch(FREE_SAMPLE_FORM_ENDPOINT, {
          method: 'POST',
          headers: isButtondown
            ? { 'Content-Type': 'application/x-www-form-urlencoded' }
            : { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: isButtondown
            ? new URLSearchParams({ email: value, tags: 'founding-member' }).toString()
            : JSON.stringify({ email: value, source: 'founding-reservation' }),
        });
      } catch (err) { /* reservation is still confirmed locally */ }
    }
    setState('done');
    setMsg(value);
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="join-title" ref={dialogRef} data-testid="join-modal">
        <button type="button" className="modal-close" aria-label="Close" onClick={onClose} ref={closeRef}><Icon name="close" size={18} /></button>
        <span className="price-ribbon">Founding Member</span>
        <h2 id="join-title">Founding Membership — $49/mo</h2>
        <p className="modal-sub">Lock in the $49/month founding rate for life. First-issue 100% money-back guarantee.</p>
        <ul className="checklist checklist-compact">
          {PRICING_FEATURES.map((f) => (
            <li key={f}><span className="check"><Icon name="check" size={14} /></span>{f}</li>
          ))}
        </ul>
        {configured ? (
          <a className="btn btn-primary btn-lg btn-block" href={STRIPE_PAYMENT_LINK} data-testid="stripe-link">
            Continue to Secure Checkout <Icon name="arrow" size={18} />
          </a>
        ) : state === 'done' ? (
          <div className="form-confirm" role="status" aria-live="polite" data-testid="reserve-confirm">
            <span className="confirm-icon"><Icon name="check" size={18} /></span>
            <div>
              <strong>Founding seat reserved!</strong>
              <p>We'll email {msg} with your secure Stripe checkout link before the next Monday brief. Your $49/mo founding rate is locked.</p>
            </div>
          </div>
        ) : (
          <form className="reserve-form" onSubmit={reserve} noValidate>
            <p className="reserve-note">Online checkout opens shortly. Reserve your founding seat and we'll send your secure Stripe checkout link:</p>
            <label htmlFor="reserve-email" className="sr-only">Email address</label>
            <div className="sample-form-row">
              <input
                id="reserve-email"
                type="email"
                placeholder="you@yourcompany.com"
                value={email}
                autoComplete="email"
                aria-invalid={state === 'invalid'}
                onChange={(e) => { setEmail(e.target.value); if (state !== 'idle') setState('idle'); }}
              />
              <button type="submit" className="btn btn-primary">Reserve My Seat</button>
            </div>
            {state === 'invalid' ? <p className="form-msg is-error" role="alert">{msg}</p> : null}
          </form>
        )}
        <p className="modal-foot mono">Secure payments by Stripe • {SITE_DOMAIN}</p>
      </div>
    </div>
  );
}

export default function App() {
  const [joinOpen, setJoinOpen] = useState(false);
  const openJoin = () => setJoinOpen(true);
  const closeJoin = () => setJoinOpen(false);
  return (
    <>
      <Nav onJoin={openJoin} />
      <main>
        <Hero onJoin={openJoin} />
        <PermitMapSection />
        <Sample />
        <Why />
        <Pricing onJoin={openJoin} />
        <Faq />
      </main>
      <Footer />
      <JoinModal open={joinOpen} onClose={closeJoin} />
    </>
  );
}
