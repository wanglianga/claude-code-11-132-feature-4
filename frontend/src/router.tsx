import { useEffect, useState } from "react";
import type { ReactNode } from "react";

/** Minimal hash router: #/path/:param?query */
export function useHashRoute() {
  const [hash, setHash] = useState(window.location.hash || "#/");
  useEffect(() => {
    const onChange = () => setHash(window.location.hash || "#/");
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return hash;
}

export function Link({
  href,
  children,
  className,
  style,
  onClick,
}: {
  href: string;
  children: ReactNode;
  className?: string;
  style?: React.CSSProperties;
  onClick?: () => void;
}) {
  return (
    <a
      href={href}
      className={className}
      style={style}
      onClick={() => {
        onClick?.();
      }}
    >
      {children}
    </a>
  );
}

export function navigate(hash: string) {
  window.location.hash = hash;
}
