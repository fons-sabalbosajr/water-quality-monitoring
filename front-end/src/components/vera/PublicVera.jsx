import { lazy, Suspense, useEffect, useState } from 'react';
import { useLocation } from 'react-router';
import api from '../../api/axios';

// VERA on the public pages, off until a developer turns on "Public pages" in
// Developer Manager → VERA Assistant. The chat's code only downloads once the
// server says it is on, so a public visitor does not pay for a hidden feature.

const VeraChat = lazy(() => import('./VeraChat'));

const pageKeyFromPath = (pathname) => {
  const path = String(pathname || '').toLowerCase();
  const rules = [
    [/\/welcome\/?$/, 'welcome'],
    [/\/admin\/?$/, 'signin'],
    [/\/register\/?$/, 'register'],
    [/\/forgot-password\/?$/, 'forgot-password'],
    [/\/reset-password\//, 'reset-password'],
    [/\/public-dashboard\/?$/, 'public-dashboard'],
  ];
  return rules.find(([re]) => re.test(path))?.[1] || '';
};

export default function PublicVera() {
  const { pathname } = useLocation();
  const page = pageKeyFromPath(pathname);
  const [enabled, setEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.get('/vera/public-status')
      .then(({ data }) => { if (!cancelled) setEnabled(Boolean(data?.enabled)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  if (!page || !enabled) return null;
  return (
    <Suspense fallback={null}>
      <VeraChat variant="public" activeMenu={page} />
    </Suspense>
  );
}
