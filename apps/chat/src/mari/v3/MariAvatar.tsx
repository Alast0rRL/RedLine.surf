/**
 * Мари — пока заглушка: мягкий силуэт, который дышит и моргает. Живая 3D-Мари (VRM, мимика, губы,
 * смена моделей) — этап 4 (SPEC Мари 3.0, 3.2); там этот компонент заменится, место на экране то же.
 *
 * mood: calm — обычная; strict — хмурится (например, пора пить воду, а не пил).
 */
export function MariAvatar({ mood = 'calm' }: { mood?: 'calm' | 'strict' }) {
  return (
    <div className={`mari3-avatar is-${mood}`} aria-label="Мари" role="img">
      <span className="mari3-avatar__halo" aria-hidden="true" />
      <svg className="mari3-avatar__body" viewBox="0 0 200 320" aria-hidden="true">
        {/* волосы сзади, шея и плечи */}
        <path className="mari3-avatar__hair" d="M52 118 C40 60 70 22 100 22 C130 22 160 60 148 118 L156 196 C140 188 128 176 122 160 L78 160 C72 176 60 188 44 196 Z" />
        <path className="mari3-avatar__skin" d="M88 150 L112 150 L114 178 L86 178 Z" />
        <path className="mari3-avatar__cloth" d="M30 320 C30 236 52 196 100 190 C148 196 170 236 170 320 Z" />
        {/* лицо */}
        <ellipse className="mari3-avatar__skin" cx="100" cy="104" rx="38" ry="46" />
        <path className="mari3-avatar__hair" d="M62 96 C66 58 92 46 112 50 C134 54 140 76 140 96 C124 84 104 74 86 76 C76 84 68 92 62 96 Z" />
        <g className="mari3-avatar__eyes">
          <ellipse cx="86" cy="108" rx="5" ry="6.5" />
          <ellipse cx="114" cy="108" rx="5" ry="6.5" />
        </g>
        <path className="mari3-avatar__brows" d="M78 96 L92 95 M108 95 L122 96" />
        <path className="mari3-avatar__mouth" d="M92 130 Q100 136 108 130" />
      </svg>
    </div>
  );
}
