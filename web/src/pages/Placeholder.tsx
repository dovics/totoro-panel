export default function PlaceholderPage({ title, phase, desc }: { title: string; phase: string; desc: string }) {
  return (
    <div className="space-y-4">
      <h1 className="text-lg font-semibold">{title}</h1>
      <div className="card flex flex-col items-center justify-center py-16 text-center">
        <div className="text-4xl">🚧</div>
        <div className="mt-3 text-sm text-zinc-300">
          {title}将在 <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-xs">{phase}</span> 交付
        </div>
        <p className="mt-2 max-w-md text-xs text-zinc-500">{desc}</p>
      </div>
    </div>
  );
}
