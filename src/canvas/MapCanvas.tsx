import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import Konva from 'konva';
import { Circle, Group, Layer, Line, Rect, Stage, Text, Transformer } from 'react-konva';
import type { KonvaEventObject } from 'konva/lib/Node';
import {
  LAYER_IDS,
  type CharacteristicFlags,
  type GameMap,
  type ID,
  type Ship,
  type Team,
  type PathObject,
  type ShapeObject,
  type ShipObject,
  type TacticalObject,
  type TextObject,
  type Vec2,
} from '@/types/model';
import { effectiveFlags, getActivePage, useStore } from '@/state/store';
import { useReplayStore } from '@/state/replay';
import { useAsset, useAssetState } from '@/state/assets';
import { MapBackground } from './MapBackground';
import { ReplayLayer } from './ReplayLayer';
import { OverlayLayer } from './OverlayLayer';
import { useOverlayStore } from '@/state/overlay';
import { CapZones } from './CapZones';
import { ObjectNode, flatten } from './ObjectNode';
import { ShipLabel, ShipNode, ShipRanges, attachmentName } from './ShipNode';
import { DEFAULT_EXPORT, setCanvasApi, type ExportOptions } from './canvasBridge';
import { clamp, dist, simplifyPath, uid, gridRef } from '@/lib/util';
import { DEVELOPER_CREDIT } from '@/lib/credit';
import { createMarker, createNumber, createPath, createShape, createText } from '@/lib/factory';
import { canvasThemeFor, type CanvasTheme } from '@/state/theme';
import { keyLabel, t } from '@/i18n';

/** Ship icon size at 1× scale; Settings → Ship icon scale multiplies it. */
const SHIP_ICON_PX = 30;

const FALLBACK_W = 30000;
const FALLBACK_H = 30000;

/**
 * Fraction of the viewport the map sheet occupies. The map is fixed: it is
 * always centred and always shown whole, with this margin left as a small
 * border on the sides. There is no pan and no zoom, so this is the only
 * camera state the canvas ever has.
 */
const FIT_MARGIN = 0.94;

/** Room the credit line takes, in pixels. The height is its line height in the stylesheet. */
const CREDIT_SIZE = { width: 96, height: 14 };

/** How long a click ping takes to spread and fade, in milliseconds. */
const PING_MS = 620;
/** How far behind the leading ring the second one follows, as a fraction of PING_MS. */
const PING_TRAIL = 0.22;
/** While the button is held on the water, a fresh ping follows the cursor this often. */
const PING_DRAG_MS = 70;

/** A click ping in flight. Purely a flash of feedback: never part of the plan. */
interface Ping {
  id: ID;
  x: number;
  y: number;
  colour: string;
}

type DraftState =
  | { kind: 'shape'; obj: TacticalObject; start: Vec2 }
  | { kind: 'poly'; obj: TacticalObject; points: Vec2[]; cursor: Vec2 }
  | null;

interface ContextMenuState {
  x: number;
  y: number;
  world: Vec2;
  objectId: ID | null;
}

export default function MapCanvas() {
  const containerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Konva.Stage>(null);
  const trRef = useRef<Konva.Transformer>(null);
  const contentRef = useRef<Konva.Layer>(null);

  const project = useStore((s) => s.project);
  const page = useStore(getActivePage);
  const maps = useStore((s) => s.maps);
  const capLayouts = useStore((s) => s.capLayouts);
  const ships = useStore((s) => s.ships);
  const icons = useStore((s) => s.icons);
  const camera = useStore((s) => s.camera);
  const tool = useStore((s) => s.tool);
  const toolOptions = useStore((s) => s.toolOptions);
  const selection = useStore((s) => s.selection);
  const activeLayerId = useStore((s) => s.activeLayerId);
  const fitRequest = useStore((s) => s.fitRequest);
  const blueprintArmed = useStore((s) => !!s.blueprintSpawn);
  // Subscribing here is what makes a theme switch repaint the map: the palette
  // then flows down as a prop and invalidates every memoised Konva node.
  const themeName = useStore((s) => s.settings.theme);

  // Replay playback. Subscribed here rather than passed down so a frame change
  // repaints the canvas without touching the project store or the undo stack.
  const replayMode = useReplayStore((s) => s.mode);
  const replayTimelineRaw = useReplayStore((s) => s.timeline);
  const replayFrame = useReplayStore((s) => s.frame);
  const replayView = useReplayStore((s) => s.view);
  const replayPaths = useReplayStore((s) => s.paths);
  const replayTrailIds = useReplayStore((s) => s.trails);
  const replayTrailStyles = useReplayStore((s) => s.trailStyles);
  const replayTrails = useMemo(() => new Set(replayTrailIds), [replayTrailIds]);
  const replayOpacity = useReplayStore((s) => s.opacity);
  const replayTimeline = replayMode === 'replay' ? replayTimelineRaw : null;
  const overlay = useOverlayStore();

  const [size, setSize] = useState({ width: 800, height: 600 });
  const [draft, setDraft] = useState<DraftState>(null);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  // Not state: a move would re-render the whole map. Only the readout listens.
  const cursor = useMemo(() => cursorStore(), []);
  const [editingText, setEditingText] = useState<{ id: ID; value: string } | null>(null);
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const [exportOpts, setExportOpts] = useState<ExportOptions | null>(null);
  const [pings, setPings] = useState<Ping[]>([]);
  /** Time of the last ping while the button is held on empty water; null when not pinging. */
  const pingDrag = useRef<number | null>(null);

  /**
   * The move in progress: the node under the pointer, and everything that
   * travels with it. Each follower is held with the position it started from,
   * so a frame places it at start + delta rather than nudging it by whatever
   * the last frame left behind.
   */
  const dragRef = useRef<{ lead: Konva.Node; origin: Vec2; followers: { node: Konva.Node; start: Vec2 }[] } | null>(
    null,
  );
  const fitScaleRef = useRef(0.02);

  const plannedMap: GameMap | null = useMemo(
    () => maps.find((m) => m.id === page?.mapId) ?? null,
    [maps, page?.mapId],
  );

  /**
   * The map the replay was actually played on.
   *
   * A replay knows its own ground, and it has nothing to do with whichever map
   * the page was planning against. Matched on `spaceName`, which the timeline
   * header carries in the game's own form, preferring a live map over an
   * archived stand-in — those have a cap layout burned into the artwork.
   */
  const replayMap: GameMap | null = useMemo(() => {
    const space = replayTimelineRaw?.header.map?.name;
    if (!space) return null;
    const matches = maps.filter((m) => m.spaceName === space);
    return matches.find((m) => !m.archived) ?? matches[0] ?? null;
  }, [maps, replayTimelineRaw]);

  // Replay mode draws the battle's own map, never the page's.
  const inReplay = replayMode === 'replay';
  const map: GameMap | null = inReplay ? replayMap : plannedMap;
  const { image: mapImage, error: mapImageError } = useAssetState('map', map?.file, map?.mime ?? '', map?.updatedAt);

  // With no map for the battle in the library, the timeline still knows how
  // big the ground is, so the replay can be drawn to scale over bare water
  // rather than over the wrong island chain.
  const replayExtent = replayTimelineRaw ? replayTimelineRaw.spaceSize * 30 : 0;
  const worldW = map?.widthMeters ?? (inReplay && replayExtent ? replayExtent : FALLBACK_W);
  const worldH = map?.heightMeters ?? (inReplay && replayExtent ? replayExtent : FALLBACK_H);

  const shipById = useMemo(() => new Map(ships.map((s) => [s.id, s])), [ships]);
  const iconById = useMemo(() => new Map(icons.map((i) => [i.id, i])), [icons]);
  const teamById = useMemo(() => new Map((project?.teams ?? []).map((t) => [t.id, t])), [project?.teams]);

  const theme = canvasThemeFor(themeName);
  const inv = 1 / camera.scale;
  const gridCols = page?.mapView.gridCols ?? map?.gridCols ?? 10;
  const gridRows = page?.mapView.gridRows ?? map?.gridRows ?? 10;
  /**
   * At its widest a ping spans about half a grid square, so it reads as a
   * gesture at the spot rather than as something drawn on the plan.
   */
  const pingRadius = Math.min(worldW / gridCols, worldH / gridRows) / 4;
  // The credit goes on the empty ground around the map, never on it: in the
  // corner when the band beside the map is wide enough to hold it, and
  // otherwise in the band below, in line with the map's edge. Only a pane too
  // small to leave even that strip goes without.
  const bandRight = size.width - (camera.x + worldW * camera.scale);
  const bandBelow = size.height - (camera.y + worldH * camera.scale);
  const creditStyle =
    bandRight >= CREDIT_SIZE.width + 20
      ? { right: 10, bottom: 8 }
      : bandBelow >= CREDIT_SIZE.height
        ? { right: Math.max(bandRight, 4), bottom: (bandBelow - CREDIT_SIZE.height) / 2 }
        : null;
  const iconScale = useStore((s) => s.settings.shipIconScale);
  const showCursorPosition = useStore((s) => s.settings.showCursorPosition);
  const iconSize = SHIP_ICON_PX * iconScale;

  /* ------------------------------------------------------------------ */
  /* Sizing & camera                                                     */
  /* ------------------------------------------------------------------ */

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ width: el.clientWidth, height: el.clientHeight });
    });
    ro.observe(el);
    setSize({ width: el.clientWidth, height: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const fit = useCallback(() => {
    const scale = Math.min(size.width / worldW, size.height / worldH) * FIT_MARGIN;
    fitScaleRef.current = Math.min(size.width / worldW, size.height / worldH);
    useStore.getState().setCamera({
      scale,
      x: (size.width - worldW * scale) / 2,
      y: (size.height - worldH * scale) / 2,
    });
  }, [size.width, size.height, worldW, worldH]);

  useEffect(() => {
    fitScaleRef.current = Math.min(size.width / worldW, size.height / worldH);
  }, [size.width, size.height, worldW, worldH]);

  useEffect(() => {
    if (size.width > 0 && size.height > 0) fit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitRequest, size.width, size.height, worldW, worldH]);

  const toWorld = useCallback(
    (p: Vec2): Vec2 => ({ x: (p.x - camera.x) / camera.scale, y: (p.y - camera.y) / camera.scale }),
    [camera],
  );
  const toScreen = useCallback(
    (p: Vec2): Vec2 => ({ x: p.x * camera.scale + camera.x, y: p.y * camera.scale + camera.y }),
    [camera],
  );

  const pointerWorld = useCallback((): Vec2 => {
    const stage = stageRef.current;
    const p = stage?.getPointerPosition();
    if (!p) return { x: 0, y: 0 };
    return toWorld(p);
  }, [toWorld]);

  /* ------------------------------------------------------------------ */
  /* Public canvas API                                                   */
  /* ------------------------------------------------------------------ */

  useEffect(() => {
    setCanvasApi({
      fit,
      screenToWorld: toWorld,
      worldToScreen: toScreen,
      exportImage: async (opts) => doExport(opts),
      fitScale: () => fitScaleRef.current,
      viewport: () => ({ width: size.width, height: size.height }),
      worldSize: () => ({ width: worldW, height: worldH }),
    });
    return () => setCanvasApi(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fit, toWorld, toScreen, size.width, size.height, worldW, worldH]);

  /**
   * Renders the map to an image at the requested resolution.
   *
   * The export re-uses the live scene graph with a temporary set of category
   * overrides, so whatever is hidden on screen — a layer, a ship's radar
   * ring — is hidden in the file as well.
   */
  const doExport = async (opts: ExportOptions): Promise<string | null> => {
    const stage = stageRef.current;
    if (!stage) return null;
    const prevCamera = useStore.getState().camera;
    // Selection is a working state, not part of the plan: highlights and the
    // transformer handles would otherwise be baked into the file.
    const prevSelection = useStore.getState().selection;
    useStore.getState().clearSelection();

    setExportOpts(opts);
    const scale = Math.min(size.width / worldW, size.height / worldH);
    useStore.getState().setCamera({
      scale,
      x: (size.width - worldW * scale) / 2,
      y: (size.height - worldH * scale) / 2,
    });

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    stage.batchDraw();

    const rect = {
      x: (size.width - worldW * scale) / 2,
      y: (size.height - worldH * scale) / 2,
      width: worldW * scale,
      height: worldH * scale,
    };
    const pixelRatio = clamp(opts.width / rect.width, 0.2, 12);

    let url: string | null = null;
    try {
      url = stage.toDataURL({
        ...rect,
        pixelRatio,
        mimeType: opts.format === 'jpg' ? 'image/jpeg' : 'image/png',
        quality: opts.quality,
      });
    } catch {
      url = null;
    }

    setExportOpts(null);
    useStore.getState().setCamera(prevCamera);
    useStore.getState().select(prevSelection);
    return url;
  };

  /* ------------------------------------------------------------------ */
  /* Tool interactions                                                   */
  /* ------------------------------------------------------------------ */

  /**
   * Resolves the layer a newly drawn object belongs on.
   *
   * The Grid entry is a background pseudo-layer that exists only to toggle the
   * grid and coordinates; a locked layer cannot be edited afterwards. Neither
   * is ever a legal target, so both fall through to a real drawing layer.
   */
  const layerFor = (): ID => {
    const layers = page?.layers ?? [];
    // In replay mode there is only one layer being drawn, so anything created
    // goes there regardless of what the Layers panel has selected.
    if (inReplay) return LAYER_IDS.replay;
    const usable = (id: string) => layers.some((l) => l.id === id && !l.locked && l.id !== LAYER_IDS.grid);

    // The selected layer, if it can hold objects; otherwise drawn objects
    // land on Annotations.
    if (usable(activeLayerId)) return activeLayerId;
    if (usable(LAYER_IDS.annotations)) return LAYER_IDS.annotations;
    return layers.find((l) => !l.locked && l.id !== LAYER_IDS.grid)?.id ?? LAYER_IDS.annotations;
  };

  const onMouseDown = (e: KonvaEventObject<MouseEvent>) => {
    setMenu(null);
    const stage = stageRef.current;
    if (!stage || !page) return;
    const pos = stage.getPointerPosition();
    if (!pos) return;
    const world = toWorld(pos);
    const onEmpty = e.target === stage || e.target.name() === 'backdrop';

    if (e.evt.button !== 0) return;

    // An armed blueprint takes the click, whatever the tool: its ships land
    // around it as a team spawns in game.
    if (useStore.getState().blueprintSpawn) {
      if (inReplay) return;
      useStore.getState().spawnBlueprint(world, { width: worldW, height: worldH });
      return;
    }

    // Select works on one object at a time: empty water has nothing to offer
    // it but a way to let go of that object.
    if (tool === 'select') {
      if (onEmpty) {
        useStore.getState().clearSelection();
        ping(toWorld(pos));
        pingDrag.current = performance.now();
      }
      return;
    }
    if (tool === 'marquee') {
      if (onEmpty) {
        if (!e.evt.shiftKey) useStore.getState().clearSelection();
        setMarquee({ x: pos.x, y: pos.y, w: 0, h: 0 });
      }
      return;
    }

    // Single-click placements
    if (tool === 'marker') {
      useStore.getState().addObjects([createMarker(layerFor(), world, toolOptions.markerColor)]);
      return;
    }
    if (tool === 'number') {
      const n = toolOptions.numberCounter;
      useStore.getState().addObjects([createNumber(layerFor(), world, n)]);
      useStore.getState().patchToolOptions({ numberCounter: n + 1 });
      return;
    }
    if (tool === 'text') {
      // The editor that opens below focuses itself, and the browser's default
      // mousedown action would immediately hand focus back to the document:
      // the editor would blur, commit an empty string and delete itself before
      // a single key could be typed.
      e.evt.preventDefault();
      // A click while a note is open only finishes it, so clicking away is a
      // way to confirm; the next click starts a new note.
      if (editingText) {
        commitTextEdit();
        return;
      }
      const obj = createText(layerFor(), world, '', toolOptions.fontSize);
      useStore.getState().addObjects([obj]);
      setEditingText({ id: obj.id, value: '' });
      return;
    }
    // Multi-click polygons
    if (tool === 'polygon' || tool === 'area') {
      setDraft((prev) => {
        if (prev?.kind === 'poly') {
          return { ...prev, points: [...prev.points, world], cursor: world };
        }
        const obj = createPath(tool as PathObject['type'], layerFor(), world, [], toolOptions.stroke);
        return { kind: 'poly', obj, points: [world], cursor: world };
      });
      return;
    }

    // Drag-defined objects
    const dragTools: Record<string, true> = {
      freehand: true, line: true, arrow: true, doubleArrow: true, curvedArrow: true,
      rect: true, roundRect: true, circle: true, ruler: true,
    };
    if (dragTools[tool]) {
      let obj: TacticalObject;
      if (['rect', 'roundRect', 'circle'].includes(tool)) {
        obj = createShape(tool as ShapeObject['type'], layerFor(), world, 0, 0, toolOptions.stroke);
      } else {
        // A ruler started on a ship measures from its centre and shows its travel time.
        const from =
          tool === 'ruler'
            ? page.objects.find((o) => o.type === 'ship' && Math.hypot(o.x - world.x, o.y - world.y) <= iconSize * inv * 0.6)
            : undefined;
        const origin = from ? { x: from.x, y: from.y } : world;
        obj = createPath(tool as PathObject['type'], layerFor(), origin, [
          { x: 0, y: 0 },
          { x: 0, y: 0 },
        ], toolOptions.stroke);
        if (from) (obj as PathObject).fromShipId = from.id;
        setDraft({ kind: 'shape', obj, start: origin });
        return;
      }
      setDraft({ kind: 'shape', obj, start: world });
    }
  };

  const onMouseMove = (e: KonvaEventObject<MouseEvent>) => {
    const stage = stageRef.current;
    if (!stage) return;
    const pos = stage.getPointerPosition();
    if (!pos) return;
    const raw = toWorld(pos);
    cursor.set(raw);
    const world = raw;

    // A release outside the canvas never reaches onMouseUp, so check the button too.
    if (pingDrag.current !== null && !(e.evt.buttons & 1)) pingDrag.current = null;
    if (pingDrag.current !== null) {
      const now = performance.now();
      if (now - pingDrag.current >= PING_DRAG_MS) {
        pingDrag.current = now;
        ping(raw);
      }
      return;
    }

    if (marquee) {
      setMarquee({ x: marquee.x, y: marquee.y, w: pos.x - marquee.x, h: pos.y - marquee.y });
      return;
    }

    setDraft((prev) => {
      if (!prev) return prev;
      if (prev.kind === 'poly') return { ...prev, cursor: world };

      const { obj, start } = prev;
      if (obj.type === 'freehand') {
        const p = obj as PathObject;
        const next = [...p.points, { x: world.x - obj.x, y: world.y - obj.y }];
        return { ...prev, obj: { ...p, points: next } as TacticalObject };
      }
      if (['rect', 'roundRect', 'circle'].includes(obj.type)) {
        const s = obj as ShapeObject;
        if (obj.type === 'circle') {
          const r = dist(start, world);
          return { ...prev, obj: { ...s, x: start.x, y: start.y, rx: r, ry: r } as TacticalObject };
        }
        const cx = (start.x + world.x) / 2;
        const cy = (start.y + world.y) / 2;
        return {
          ...prev,
          obj: {
            ...s,
            x: cx,
            y: cy,
            rx: Math.abs(world.x - start.x) / 2,
            ry: Math.abs(world.y - start.y) / 2,
            cornerRadius: s.type === 'roundRect' ? Math.min(Math.abs(world.x - start.x), Math.abs(world.y - start.y)) * 0.12 : 0,
          } as TacticalObject,
        };
      }
      const p = obj as PathObject;
      return {
        ...prev,
        obj: { ...p, points: [{ x: 0, y: 0 }, { x: world.x - obj.x, y: world.y - obj.y }] } as TacticalObject,
      };
    });
  };

  /**
   * Marks a spot on the water for a moment. Used to answer a click that
   * selected nothing, which would otherwise land with no response at all.
   */
  const ping = (world: Vec2) => {
    const id = uid('ping-');
    // Bounded so a drummed-on canvas cannot pile up animations; a drag trail
    // needs about PING_MS / PING_DRAG_MS of them alive at once.
    setPings((prev) => [...prev.slice(-11), { id, x: world.x, y: world.y, colour: toolOptions.stroke.color }]);
  };

  const finishMarquee = (additive: boolean) => {
    if (!marquee || !page) return setMarquee(null);
    const box = {
      x: Math.min(marquee.x, marquee.x + marquee.w),
      y: Math.min(marquee.y, marquee.y + marquee.h),
      width: Math.abs(marquee.w),
      height: Math.abs(marquee.h),
    };
    setMarquee(null);
    if (box.width < 3 && box.height < 3) {
      ping(toWorld({ x: marquee.x, y: marquee.y }));
      return;
    }

    const layer = contentRef.current;
    if (!layer) return;
    const hits: ID[] = [];
    for (const node of layer.find('.object')) {
      const id = node.id();
      if (!id) continue;
      const r = node.getClientRect();
      const intersects =
        r.x < box.x + box.width && r.x + r.width > box.x && r.y < box.y + box.height && r.y + r.height > box.y;
      if (intersects) hits.push(id);
    }
    useStore.getState().select(hits, additive);
  };

  const commitDraft = () => {
    const current = draft;
    setDraft(null);
    if (!current) return;

    if (current.kind === 'shape') {
      const obj = current.obj;
      // Reject accidental click-sized objects.
      if ('rx' in obj && (obj as ShapeObject).rx < 50) {
        return;
      } else if ('points' in obj) {
        const p = obj as PathObject;
        if (p.type === 'freehand') {
          const simplified = simplifyPath(p.points, Math.max(30, 4 / camera.scale));
          if (simplified.length < 2) return;
          useStore.getState().addObjects([{ ...p, points: simplified } as TacticalObject]);
          return;
        }
        if (p.points.length < 2 || dist(p.points[0], p.points[1]) < 60) return;
      }
      useStore.getState().addObjects([obj]);
    }
  };

  const finishPolygon = () => {
    const current = draft;
    setDraft(null);
    if (!current || current.kind !== 'poly' || current.points.length < 3) return;
    const origin = current.points[0];
    const rel = current.points.map((p: Vec2) => ({ x: p.x - origin.x, y: p.y - origin.y }));
    useStore
      .getState()
      .addObjects([{ ...(current.obj as PathObject), x: origin.x, y: origin.y, points: rel } as TacticalObject]);
  };

  const onMouseUp = (e: KonvaEventObject<MouseEvent>) => {
    pingDrag.current = null;
    if (marquee) {
      finishMarquee(e.evt.shiftKey);
      return;
    }
    if (draft?.kind === 'shape') commitDraft();
  };

  const onDblClick = (e: KonvaEventObject<MouseEvent>) => {
    if (draft?.kind === 'poly') {
      finishPolygon();
      return;
    }
    const id = e.target.findAncestor('.object', true)?.id() ?? e.target.id();
    const obj = page?.objects.find((o) => o.id === id);
    if (obj && (obj.type === 'text' || obj.type === 'number')) {
      setEditingText({ id: obj.id, value: (obj as TextObject).text });
    }
  };

  /* ------------------------------------------------------------------ */
  /* Object selection & dragging                                         */
  /* ------------------------------------------------------------------ */

  const onNodeClick = (e: KonvaEventObject<MouseEvent>) => {
    if (tool !== 'select' && tool !== 'marquee') return;
    const node = e.target.findAncestor('.object', true) ?? e.target;
    const id = node.id();
    if (!id) return;
    e.cancelBubble = true;
    // In Multi-select a click adds to the group or takes away from it; in
    // Select it replaces whatever was held.
    if (tool === 'marquee') useStore.getState().toggleSelect(id);
    else useStore.getState().select([id]);
  };

  /**
   * Whether the pointer may move an object. Asked again of every member of a
   * group before it is carried along, so a marquee that swept up a locked
   * object does not drag it off with the rest.
   */
  const isDraggable = (o: TacticalObject): boolean => {
    if (tool !== 'select' && tool !== 'marquee') return false;
    if (o.locked || exportOpts) return false;
    const layer = page?.layers.find((l) => l.id === o.layerId);
    if (layer?.locked) return false;
    if (o.type === 'ship' && o.teamId && teamById.get(o.teamId)?.locked) return false;
    return true;
  };

  /**
   * Starts a move. In Select that is the one object under the pointer; in
   * Multi-select it is the whole group, which the object joins if it was not
   * already part of it.
   *
   * Nothing but this handler ever moves a group. The transformer would do it
   * too if it were handed more than one node, by starting a drag of its own on
   * every other member, and two movers on the same nodes is what threw ships
   * on top of each other.
   */
  const onDragStart = (e: KonvaEventObject<DragEvent>) => {
    const lead = e.target;
    const id = lead.id();
    const layer = contentRef.current;
    if (!id || !layer || !page || dragRef.current) return;

    const store = useStore.getState();
    let group: ID[] = [id];
    if (tool === 'marquee') {
      if (!selection.includes(id)) store.select([id], true);
      group = [...new Set([...selection, id])];
    } else if (selection.length !== 1 || selection[0] !== id) {
      store.select([id]);
    }
    store.pushHistory();

    const followers: { node: Konva.Node; start: Vec2 }[] = [];
    const follow = (node: Konva.Node) => followers.push({ node, start: node.position() });
    for (const memberId of group) {
      if (memberId !== id) {
        const obj = page.objects.find((o) => o.id === memberId);
        const node = layer.findOne(`#${memberId}`);
        if (!obj || !node || !isDraggable(obj)) continue;
        follow(node);
      }
      // A ship's name and range rings are drawn beside its marker, not inside it.
      layer.find(`.${attachmentName(memberId)}`).forEach(follow);
    }
    dragRef.current = { lead, origin: lead.position(), followers };
  };

  const onDragMove = (e: KonvaEventObject<DragEvent>) => {
    const state = dragRef.current;
    if (!state || e.target !== state.lead) return;
    const { lead, origin, followers } = state;
    // Imperative, so a group drag stays smooth without a store write per frame.
    const dx = lead.x() - origin.x;
    const dy = lead.y() - origin.y;
    for (const { node, start } of followers) node.position({ x: start.x + dx, y: start.y + dy });
  };

  const onDragEnd = (e: KonvaEventObject<DragEvent>) => {
    const state = dragRef.current;
    if (!state || e.target !== state.lead) return;
    dragRef.current = null;
    const { lead, followers } = state;

    // Attachments are not objects: they take their place from the ship they
    // belong to, so only nodes that carry an object's id are written back.
    const patches = [{ node: lead }, ...followers]
      .filter(({ node }) => node.hasName('object'))
      .map(({ node }) => ({ id: node.id(), x: node.x(), y: node.y() }));

    // Single commit for the whole gesture; history was pushed on drag start.
    useStore.getState().moveObjectsTo(patches);
  };

  /* ------------------------------------------------------------------ */
  /* Transformer                                                         */
  /* ------------------------------------------------------------------ */

  const resizableTypes = new Set(['rect', 'roundRect', 'circle', 'text']);

  useEffect(() => {
    const tr = trRef.current;
    const layer = contentRef.current;
    if (!tr || !layer) return;
    // One object or none. A group is moved by the drag handlers alone, and
    // has no handles to turn or resize it by.
    const node = tool === 'select' && selection.length === 1 && !editingText ? layer.findOne(`#${selection[0]}`) : null;
    tr.nodes(node?.isVisible() ? [node] : []);
    tr.getLayer()?.batchDraw();
  }, [selection, tool, editingText, page?.objects]);

  const selectedObjects = useMemo(
    () => (page?.objects ?? []).filter((o) => selection.includes(o.id)),
    [page?.objects, selection],
  );
  const allowResize =
    selectedObjects.length > 0 && selectedObjects.every((o) => resizableTypes.has(o.type));

  const onTransformEnd = () => {
    const layer = contentRef.current;
    if (!layer || !page) return;
    useStore.getState().pushHistory();

    for (const id of selection) {
      const node = layer.findOne(`#${id}`);
      const obj = page.objects.find((o) => o.id === id);
      if (!node || !obj) continue;
      const sx = node.scaleX();
      const sy = node.scaleY();
      const patch: Record<string, unknown> = {
        x: node.x(),
        y: node.y(),
        rotation: Math.round(node.rotation() * 10) / 10,
      };

      if (sx !== 1 || sy !== 1) {
        const avg = (Math.abs(sx) + Math.abs(sy)) / 2;
        if (obj.type === 'circle') {
          patch.rx = (obj as ShapeObject).rx * avg;
          patch.ry = patch.rx;
        } else if (obj.type === 'rect' || obj.type === 'roundRect') {
          patch.rx = (obj as ShapeObject).rx * Math.abs(sx);
          patch.ry = (obj as ShapeObject).ry * Math.abs(sy);
        } else if (obj.type === 'text' || obj.type === 'number') {
          patch.fontSize = Math.max(20, (obj as TextObject).fontSize * avg);
        }
      }
      node.scale({ x: 1, y: 1 });
      useStore.getState().updateObject(id, patch as Partial<TacticalObject>, { history: false });
    }
  };

  /* ------------------------------------------------------------------ */
  /* Context menu / drop / text editing                                  */
  /* ------------------------------------------------------------------ */

  const onContextMenu = (e: KonvaEventObject<PointerEvent>) => {
    e.evt.preventDefault();
    const stage = stageRef.current;
    const pos = stage?.getPointerPosition();
    if (!pos) return;
    const node = e.target.findAncestor('.object', true) ?? e.target;
    const id = node.id() || null;
    if (id && !selection.includes(id)) useStore.getState().select([id]);
    setMenu({ x: pos.x, y: pos.y, world: toWorld(pos), objectId: id });
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const shipId = e.dataTransfer.getData('application/x-wows-ship');
    const teamId = e.dataTransfer.getData('application/x-wows-team');
    if (!shipId) return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const world = toWorld({ x: e.clientX - rect.left, y: e.clientY - rect.top });
    useStore.getState().placeShip(shipId, world, teamId || undefined);
  };

  const commitTextEdit = () => {
    if (!editingText) return;
    const value = editingText.value.trim();
    if (!value) useStore.getState().removeObjects([editingText.id]);
    else useStore.getState().updateObject(editingText.id, { text: value } as Partial<TacticalObject>);
    setEditingText(null);
  };

  /* ------------------------------------------------------------------ */
  /* Render                                                              */
  /* ------------------------------------------------------------------ */

  if (!page || !project) {
    return <div className="canvas-empty" ref={containerRef} />;
  }

  const ex = exportOpts;
  const show = {
    background: ex ? ex.background : true,
    grid: ex ? ex.grid : true,
    caps: ex ? ex.caps : true,
    ships: ex ? ex.ships : true,
    ranges: ex ? ex.ranges : true,
    annotations: ex ? ex.annotations : true,
  };

  const gridLayer = page.layers.find((l) => l.id === LAYER_IDS.grid);
  const capsLayer = page.layers.find((l) => l.id === LAYER_IDS.caps);
  const capsVisible = show.caps && (capsLayer?.visible ?? true);
  const capLayout = capsVisible ? (capLayouts.find((c) => c.id === page.capLayoutId) ?? null) : null;
  const shipObjects = page.objects.filter((o): o is ShipObject => o.type === 'ship');
  const layerById = new Map(page.layers.map((l) => [l.id, l]));

  const categoryOf = (o: TacticalObject): keyof typeof show =>
    o.type === 'ship' ? 'ships' : 'annotations';

  const isVisible = (o: TacticalObject): boolean => {
    const layer = layerById.get(o.layerId);
    if (layer && !layer.visible) return false;
    if (!o.visible) return false;
    if (!show[categoryOf(o)]) return false;
    if (o.type === 'ship') {
      const team = (o as ShipObject).teamId ? teamById.get((o as ShipObject).teamId as string) : undefined;
      if (team && !team.visible) return false;
    }
    return true;
  };

  /** The ship whose travel time a ruler shows: the one it was drawn from, while it is still on the page. */
  const travelShipFor = (o: TacticalObject): Ship | undefined => {
    if (o.type !== 'ruler' || !(o as PathObject).fromShipId) return undefined;
    const from = page?.objects.find((x) => x.id === (o as PathObject).fromShipId) as ShipObject | undefined;
    return from?.shipId ? shipById.get(from.shipId) : undefined;
  };

  const renderObject = (o: TacticalObject) => {
    if (!isVisible(o)) return null;
    if (o.type === 'ship') {
      const ship = (o as ShipObject).shipId ? shipById.get((o as ShipObject).shipId as string) : undefined;
      const iconAsset = ship?.iconId ? iconById.get(ship.iconId) : undefined;
      return (
        <ShipWithIcon
          key={o.id}
          obj={o as ShipObject}
          team={(o as ShipObject).teamId ? teamById.get((o as ShipObject).teamId as string) : undefined}
          theme={theme}
          iconFile={iconAsset?.file}
          iconMime={iconAsset?.mime}
          inv={inv}
          baseSize={iconSize}
          selected={selection.includes(o.id)}
          draggable={isDraggable(o)}
        />
      );
    }
    return (
      <ObjectNode
        key={o.id}
        obj={o}
        inv={inv}
        selected={selection.includes(o.id)}
        draggable={isDraggable(o)}
        theme={theme}
        travelShip={travelShipFor(o)}
      />
    );
  };

  const cursorClass = blueprintArmed ? 'cross' : tool === 'select' || tool === 'marquee' ? 'default' : 'cross';

  return (
    <div
      className={`canvas-host cursor-${cursorClass}`}
      ref={containerRef}
      onDrop={onDrop}
      onDragOver={(e) => e.preventDefault()}
    >
      <Stage
        ref={stageRef}
        width={size.width}
        height={size.height}
        x={camera.x}
        y={camera.y}
        scaleX={camera.scale}
        scaleY={camera.scale}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onDblClick={onDblClick}
        onClick={onNodeClick}
        onContextMenu={onContextMenu}
      >
        {/* Background: map image, grid, coordinates */}
        <Layer listening={false} visible={show.background || show.grid || capsVisible}>
          <MapBackground
            map={map}
            view={{
              ...page.mapView,
              showGrid: page.mapView.showGrid && (gridLayer?.visible ?? true) && show.grid,
              showCoordinates: page.mapView.showCoordinates && (gridLayer?.visible ?? true) && show.grid,
              mapOpacity: show.background ? page.mapView.mapOpacity : 0,
            }}
            image={mapImage}
            imageError={mapImageError}
            fallbackWidth={FALLBACK_W}
            fallbackHeight={FALLBACK_H}
            theme={theme}
          />
          {/* Above the grid, below every tactical object. */}
          {/* The page's cap layout is part of the plan, and the replay carries
              its own capture points with real ownership over time. */}
          {!inReplay && <CapZones layout={capLayout} map={map} opacity={capsLayer?.opacity ?? 1} />}
        </Layer>

        {/* Replay playback. Its own layer between the map and the plan: the
            battle reads as something happening underneath the drawing, and
            every tool keeps working on top of it. */}
        {replayTimeline && (
          <Layer listening={false}>
            <ReplayLayer
              timeline={replayTimeline}
              frame={replayFrame}
              map={map}
              options={replayView}
              inv={inv}
              opacity={replayOpacity}
            />
          </Layer>
        )}

        {/* Trails of the ships picked in the replay's lineup, up to the playback clock. */}
        {replayTimeline && replayPaths && replayTrails.size > 0 && (
          <Layer listening={false}>
            <OverlayLayer
              data={replayPaths}
              map={map}
              until={replayTimeline.clockAt(replayFrame)}
              allies
              enemies
              unique={false}
              only={null}
              pick={replayTrails}
              styleOf={replayTrailStyles}
              icons={false}
              opacity={replayOpacity}
              inv={inv}
            />
          </Layer>
        )}

        {/* Replay overlay: a battle's paths under the plan, on the map it was
            played on only, and never in an export. */}
        {!inReplay && !exportOpts && overlay.paths && overlay.paths.spaceName === map?.spaceName && (
          <Layer listening={false}>
            <OverlayLayer
              data={overlay.paths}
              map={map}
              until={overlay.until}
              allies={overlay.allies}
              enemies={overlay.enemies}
              unique={overlay.unique}
              only={overlay.only}
              opacity={overlay.opacity}
              inv={inv}
            />
          </Layer>
        )}

        {/* Content: one Konva group per tactical layer, back to front */}
        <Layer
          ref={contentRef}
          onDragStart={onDragStart}
          onDragMove={onDragMove}
          onDragEnd={onDragEnd}
        >
          {/* Invisible backdrop that catches clicks on empty water */}
          <Rect name="backdrop" x={-worldW} y={-worldH} width={worldW * 3} height={worldH * 3} />

          {/* The two modes never show each other's work. The plan was laid out
              against the page's map, which is usually not the map the battle was
              played on; replay notes were drawn over a battle. Each is nonsense
              on the other's ground, so each mode renders only its own layer. */}
          {page.layers.map((layer) => {
            if (!layer.visible) return null;
            if (inReplay !== (layer.id === LAYER_IDS.replay)) return null;

            if (layer.id === LAYER_IDS.ranges) {
              if (!show.ranges) return null;
              return (
                <Group key={layer.id} opacity={layer.opacity} listening={false}>
                  {shipObjects.filter(isVisible).map((s) => (
                    <ShipRanges
                      key={s.id}
                      obj={s}
                      ship={s.shipId ? shipById.get(s.shipId) : undefined}
                      flags={effectiveFlags(page, s)}
                      inv={inv}
                      theme={theme}
                    />
                  ))}
                </Group>
              );
            }

            const objects = page.objects.filter((o) => o.layerId === layer.id);
            if (!objects.length) return null;
            const labelled = layer.id === LAYER_IDS.ships;
            return (
              <Group key={layer.id} opacity={layer.opacity}>
                {objects.map(renderObject)}
                {/* Names come after the markers so they are never overdrawn,
                    and sit outside the marker nodes so a rotated ship keeps a
                    tight, upright selection box. */}
                {labelled &&
                  shipObjects.filter(isVisible).map((s) => (
                    <ShipLabel
                      key={`label:${s.id}`}
                      obj={s}
                      inv={inv}
                      baseSize={iconSize}
                      hasIcon={!!(s.shipId ? shipById.get(s.shipId)?.iconId : null)}
                      theme={theme}
                    />
                  ))}
              </Group>
            );
          })}
        </Layer>

        {/* Overlay: drafts, marquee, handles — never part of an export */}
        <Layer visible={!exportOpts}>
          {draft?.kind === 'shape' && (
            <ObjectNode obj={draft.obj} inv={inv} selected draggable={false} theme={theme} travelShip={travelShipFor(draft.obj)} />
          )}
          {draft?.kind === 'poly' && (
            <Group listening={false}>
              <Line
                points={flatten([...draft.points, draft.cursor])}
                stroke="#4ea3ff"
                strokeWidth={2 * inv}
                dash={[8 * inv, 6 * inv]}
                closed={false}
              />
              {draft.points.map((p, i) => (
                <Rect
                  key={i}
                  x={p.x - 4 * inv}
                  y={p.y - 4 * inv}
                  width={8 * inv}
                  height={8 * inv}
                  fill="#4ea3ff"
                />
              ))}
              <Group x={draft.cursor.x} y={draft.cursor.y} scaleX={inv} scaleY={inv}>
                <Text
                  text={t('{n} pts · double-click to finish', { n: draft.points.length })}
                  x={10}
                  y={-6}
                  fontSize={11}
                  fill="#9fb4c8"
                  fontFamily="Inter, sans-serif"
                />
              </Group>
            </Group>
          )}

          <Transformer
            ref={trRef}
            rotateEnabled={tool === 'select'}
            resizeEnabled={allowResize}
            keepRatio={false}
            rotationSnaps={[0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210, 225, 240, 255, 270, 285, 300, 315, 330, 345]}
            rotationSnapTolerance={4}
            anchorSize={8}
            anchorStroke={theme.selection}
            anchorFill={theme.sheet}
            anchorCornerRadius={2}
            borderStroke={theme.selection}
            borderDash={[4, 3]}
            // Close enough to read as part of the marker rather than a stray dot.
            rotateAnchorOffset={18}
            anchorStyleFunc={styleAnchor}
            onTransformEnd={onTransformEnd}
          />
        </Layer>

        {/* Click pings, above everything and part of nothing: left out of exports. */}
        {!exportOpts && pings.length > 0 && (
          <Layer listening={false}>
            {pings.map((p) => (
              <Ping
                key={p.id}
                x={p.x}
                y={p.y}
                colour={p.colour}
                radius={pingRadius}
                inv={inv}
                onDone={() => setPings((prev) => prev.filter((q) => q.id !== p.id))}
              />
            ))}
          </Layer>
        )}
      </Stage>

      {/* Marquee is drawn in the DOM so it stays crisp at any canvas scale */}
      {marquee && (
        <div
          className="marquee"
          style={{
            left: Math.min(marquee.x, marquee.x + marquee.w),
            top: Math.min(marquee.y, marquee.y + marquee.h),
            width: Math.abs(marquee.w),
            height: Math.abs(marquee.h),
          }}
        />
      )}

      {editingText && (
        <TextEditor
          value={editingText.value}
          screen={(() => {
            const obj = page.objects.find((o) => o.id === editingText.id);
            return obj ? toScreen({ x: obj.x, y: obj.y }) : { x: 0, y: 0 };
          })()}
          onChange={(value) => setEditingText({ ...editingText, value })}
          onCommit={commitTextEdit}
          onCancel={() => {
            const obj = page.objects.find((o) => o.id === editingText.id) as TextObject | undefined;
            if (obj && !obj.text) useStore.getState().removeObjects([editingText.id]);
            setEditingText(null);
          }}
        />
      )}

      {menu && (
        <CanvasContextMenu
          state={menu}
          onClose={() => setMenu(null)}
        />
      )}

      {showCursorPosition && (
        <CursorReadout cursor={cursor} worldW={worldW} worldH={worldH} gridCols={gridCols} gridRows={gridRows} />
      )}
      {creditStyle && (
        <div className="canvas-credit" style={creditStyle}>
          {DEVELOPER_CREDIT}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

/** The cursor's world position, for whoever subscribes; setting it re-renders nothing else. */
function cursorStore() {
  let pos: Vec2 = { x: 0, y: 0 };
  const listeners = new Set<() => void>();
  return {
    get: () => pos,
    set(next: Vec2) {
      pos = next;
      for (const l of listeners) l();
    },
    subscribe(l: () => void) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
  };
}

/** Grid square and km position under the cursor, in the map's bottom-left corner. */
function CursorReadout({
  cursor,
  worldW,
  worldH,
  gridCols,
  gridRows,
}: {
  cursor: ReturnType<typeof cursorStore>;
  worldW: number;
  worldH: number;
  gridCols: number;
  gridRows: number;
}) {
  const pos = useSyncExternalStore(cursor.subscribe, cursor.get);
  return (
    <div className="canvas-readout">
      <span className="mono">{gridRef(pos.x, pos.y, worldW, worldH, gridCols, gridRows)}</span>
      <span className="mono dim">
        {(pos.x / 1000).toFixed(2)} , {(pos.y / 1000).toFixed(2)} km
      </span>
    </div>
  );
}

/**
 * Konva draws every transformer anchor as a plain rect. The rotate handle is
 * the one that means something other than "resize", so it is given a round
 * body and the conventional circular arrow drawn into it.
 */
function styleAnchor(anchor: Konva.Rect): void {
  if (anchor.name().indexOf('rotater') === -1) return;
  const d = 14;
  anchor.width(d);
  anchor.height(d);
  anchor.offsetX(d / 2);
  anchor.offsetY(d / 2);
  anchor.cornerRadius(d / 2);
  anchor.sceneFunc(function (ctx, shape) {
    const r = shape.width() / 2;
    ctx.beginPath();
    ctx.arc(r, r, r, 0, Math.PI * 2, false);
    ctx.fillStrokeShape(shape);

    // Three-quarter arc plus a head: the standard "rotate" mark.
    const ar = r * 0.5;
    ctx.beginPath();
    ctx.arc(r, r, ar, Math.PI * 0.6, Math.PI * 2.1, false);
    ctx.strokeShape(shape);

    const a = Math.PI * 2.1;
    const tipX = r + Math.cos(a) * ar;
    const tipY = r + Math.sin(a) * ar;
    const h = r * 0.42;
    ctx.beginPath();
    ctx.moveTo(tipX + Math.cos(a - 2.4) * h, tipY + Math.sin(a - 2.4) * h);
    ctx.lineTo(tipX, tipY);
    ctx.lineTo(tipX + Math.cos(a + 0.9) * h, tipY + Math.sin(a + 0.9) * h);
    ctx.strokeShape(shape);
  });
}

function ShipWithIcon(props: {
  obj: ShipObject;
  team?: Team;
  iconFile?: string;
  iconMime?: string;
  inv: number;
  baseSize: number;
  selected: boolean;
  draggable: boolean;
  theme: CanvasTheme;
}) {
  const { iconFile, iconMime, ...rest } = props;
  const icon = useAsset('icon', iconFile, iconMime ?? '');
  return <ShipNode {...rest} icon={icon} />;
}

/**
 * One expanding ring, with a second following it out, drawn straight onto the
 * Konva node so the frames never pass through React. The whole thing lasts
 * well under a second and then asks to be taken off the page.
 */
function Ping({
  x,
  y,
  colour,
  radius,
  inv,
  onDone,
}: {
  x: number;
  y: number;
  colour: string;
  radius: number;
  inv: number;
  onDone: () => void;
}) {
  const lead = useRef<Konva.Circle>(null);
  const trail = useRef<Konva.Circle>(null);
  // Read at the end of the animation rather than captured with it, so the
  // removal always reaches the list the ping is actually in.
  const done = useRef(onDone);
  done.current = onDone;

  useEffect(() => {
    const layer = lead.current?.getLayer();
    if (!layer) return;

    // Fast off the mark and slowing as it spreads, the way a real one does.
    const step = (node: Konva.Circle | null, t: number) => {
      if (!node) return;
      const p = clamp(t, 0, 1);
      node.radius(radius * (1 - Math.pow(1 - p, 3)));
      node.opacity(p <= 0 || p >= 1 ? 0 : (1 - p) * 0.85);
    };

    const anim = new Konva.Animation((frame) => {
      const t = (frame?.time ?? 0) / PING_MS;
      step(lead.current, t);
      step(trail.current, t - PING_TRAIL);
      if (t >= 1 + PING_TRAIL) {
        anim.stop();
        done.current();
      }
    }, layer);
    anim.start();
    return () => {
      anim.stop();
    };
  }, [radius]);

  const ring = {
    x,
    y,
    radius: 0,
    opacity: 0,
    stroke: colour,
    strokeWidth: 2.2 * inv,
    listening: false,
    perfectDrawEnabled: false,
  };

  return (
    <Group listening={false}>
      <Circle ref={lead} {...ring} />
      <Circle ref={trail} {...ring} strokeWidth={1.4 * inv} />
    </Group>
  );
}

function TextEditor({
  value,
  screen,
  onChange,
  onCommit,
  onCancel,
}: {
  value: string;
  screen: Vec2;
  onChange: (v: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <textarea
      ref={ref}
      className="canvas-text-editor"
      style={{ left: screen.x, top: screen.y }}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onCommit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') onCancel();
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          onCommit();
        }
      }}
      placeholder={t('Type…')}
      spellCheck={false}
    />
  );
}

function CanvasContextMenu({ state, onClose }: { state: ContextMenuState; onClose: () => void }) {
  const selection = useStore((s) => s.selection);
  const clipboard = useStore((s) => s.clipboard);
  const page = useStore(getActivePage);
  const has = selection.length > 0;

  useEffect(() => {
    const close = () => onClose();
    /**
     * Escape dismisses the menu and stops there. It is caught before the
     * global map, or the same key would also drop the selection the menu was
     * opened on, leaving nothing to act on once it reopens.
     */
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [onClose]);

  const item = (label: string, action: () => void, enabled = true, shortcut?: string) => (
    <button
      className="ctx-item"
      disabled={!enabled}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={() => {
        action();
        onClose();
      }}
    >
      <span>{label}</span>
      {shortcut && <kbd>{keyLabel(shortcut)}</kbd>}
    </button>
  );

  const locked = page?.objects.filter((o) => selection.includes(o.id)).every((o) => o.locked) ?? false;

  return (
    <div className="ctx-menu" style={{ left: state.x, top: state.y }} onContextMenu={(e) => e.preventDefault()}>
      {item(t('Copy'), () => useStore.getState().copySelection(), has, 'Ctrl+C')}
      {item(t('Paste here'), () => useStore.getState().paste(state.world), clipboard.length > 0, 'Ctrl+V')}
      {item(t('Duplicate'), () => useStore.getState().duplicateSelection(), has, 'Ctrl+D')}
      <div className="ctx-sep" />
      {item(t('Bring to front'), () => selection.forEach((id) => useStore.getState().reorderObject(id, 'front')), has)}
      {item(t('Send to back'), () => selection.forEach((id) => useStore.getState().reorderObject(id, 'back')), has)}
      <div className="ctx-sep" />
      {item(
        locked ? t('Unlock') : t('Lock'),
        () => useStore.getState().updateObjects(selection, { locked: !locked } as Partial<TacticalObject>),
        has,
      )}
      {item(t('Delete'), () => useStore.getState().deleteSelection(), has, 'Del')}
    </div>
  );
}
