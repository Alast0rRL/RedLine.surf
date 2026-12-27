/** Волны внизу экрана (waves.js). */
export declare const WAVE_PATH: string;
export declare const WAVE_LAYERS: number[];
export declare function waveLayerTop(y: number): string;
export declare function wavesMarkup(): string;
export declare function syncWaves(root: ParentNode): void;
export declare function createWaves(opts?: { fixed?: boolean; subtle?: boolean; className?: string }): HTMLDivElement;
