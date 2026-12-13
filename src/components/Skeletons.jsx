export function HeroSkeleton() {
  return (
    <div className="relative w-full h-[52vh] min-h-[360px] rounded-2xl bg-slate-900/80 border border-white/10 animate-pulse overflow-hidden p-6 sm:p-10 flex flex-col justify-end">
      <div className="h-4 w-28 bg-slate-800 rounded mb-3" />
      <div className="h-9 w-2/3 max-w-md bg-slate-800 rounded mb-3" />
      <div className="h-4 w-full max-w-xl bg-slate-800 rounded mb-2" />
      <div className="h-4 w-4/5 max-w-lg bg-slate-800 rounded mb-5" />
      <div className="h-10 w-36 bg-slate-800 rounded-lg" />
    </div>
  );
}

export function RowSkeleton({ count = 7 }) {
  return (
    <div className="flex gap-4 overflow-hidden">
      {Array.from({ length: count }).map((_, idx) => (
        <div
          key={idx}
          className="w-36 sm:w-44 md:w-48 shrink-0 rounded-xl bg-slate-900 border border-white/10 overflow-hidden animate-pulse"
        >
          <div className="aspect-[2/3] bg-slate-800" />
          <div className="p-2.5 space-y-2">
            <div className="h-4 bg-slate-800 rounded w-4/5" />
            <div className="h-3 bg-slate-800 rounded w-1/3" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function GridSkeleton({ count = 10 }) {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
      {Array.from({ length: count }).map((_, idx) => (
        <div
          key={idx}
          className="rounded-xl bg-slate-900 border border-white/10 overflow-hidden animate-pulse"
        >
          <div className="aspect-[2/3] bg-slate-800" />
          <div className="p-2.5 space-y-2">
            <div className="h-4 bg-slate-800 rounded w-4/5" />
            <div className="h-3 bg-slate-800 rounded w-1/3" />
          </div>
        </div>
      ))}
    </div>
  );
}

export function DetailSkeleton() {
  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8 animate-pulse space-y-8">
      <div className="h-72 sm:h-96 rounded-2xl bg-slate-900 border border-white/10" />
      <div className="grid md:grid-cols-[240px_1fr] gap-6">
        <div className="aspect-[2/3] rounded-xl bg-slate-900" />
        <div className="space-y-4">
          <div className="h-8 w-2/3 bg-slate-800 rounded" />
          <div className="h-4 w-1/2 bg-slate-800 rounded" />
          <div className="h-24 w-full bg-slate-800 rounded" />
        </div>
      </div>
    </div>
  );
}

