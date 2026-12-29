import { Link, NavLink, Outlet, useLocation } from 'react-router';

import { ThemeToggle } from '~/components/theme-toggle.tsx';
import { APP_NAV, isActive } from '~/lib/nav-utils.ts';
import { cn } from 'cn';

/** Chrome for the signed-in application. The window scrolls; the header and sidebar stay put. */
export default function AppLayout() {
  const { pathname } = useLocation();

  const navigation = APP_NAV.map((item) => (
    <NavLink
      key={item.to}
      to={item.to}
      className={cn(
        'block shrink-0 rounded-md px-3 py-2 text-sm',
        isActive(item, pathname) && 'bg-accent text-accent-foreground',
      )}
    >
      {item.label}
    </NavLink>
  ));

  return (
    <div data-shell="frame">
      <header
        data-shell="header"
        className="sticky top-0 z-40 flex h-14 items-center justify-between border-b bg-background px-6"
      >
        <span className="font-semibold">{'setu-ts-example-full-stack'}</span>
        <div className="flex items-center gap-3">
          <ThemeToggle />
          {/* A link, not a form: see app/routes/_app/logout.tsx. */}
          <Link to="/logout" className="text-sm underline-offset-4 hover:underline">
            Sign out
          </Link>
        </div>
      </header>
      <nav aria-label="Mobile navigation" className="flex overflow-x-auto border-b p-2 md:hidden">
        {navigation}
      </nav>
      <div className="flex">
        <aside
          data-shell="sidebar"
          className="sticky top-14 hidden h-[calc(100dvh-3.5rem)] w-56 shrink-0 overflow-y-auto border-r p-3 md:block"
        >
          <nav aria-label="Application navigation">{navigation}</nav>
        </aside>
        <main data-shell="content" className="min-w-0 flex-1 p-6 [&_[id]]:scroll-mt-14">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
