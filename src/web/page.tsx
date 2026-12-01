import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";

export function Page({
  title,
  crumb,
  menuButton,
  actions,
  children,
}: {
  title: string;
  crumb?: string;
  menuButton?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <main className="main">
      <header className="topbar">
        {menuButton}
        <div className="breadcrumb">
          {crumb && (
            <>
              <span>{crumb}</span>
              <ChevronRight size={13} />
            </>
          )}
          <h1>{title}</h1>
        </div>
        {actions && <div className="page-actions">{actions}</div>}
      </header>
      <div className="content">{children}</div>
    </main>
  );
}
