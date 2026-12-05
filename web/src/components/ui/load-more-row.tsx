import { useEffect, useRef } from "react";
import { Spinner } from "@/components/ui/spinner";

/** The row under a list that loads the next page once it scrolls into view. */
export function LoadMoreRow({ onVisible, loading }: { onVisible: () => void; loading: boolean }) {
  const ref = useRef<HTMLLIElement>(null);
  const onVisibleRef = useRef(onVisible);
  onVisibleRef.current = onVisible;
  useEffect(() => {
    const el = ref.current;
    if (!el || loading) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) onVisibleRef.current();
    });
    io.observe(el);
    return () => io.disconnect();
  }, [loading]);
  return (
    <li ref={ref} className="flex justify-center py-3" aria-busy={loading}>
      {loading && <Spinner />}
    </li>
  );
}
