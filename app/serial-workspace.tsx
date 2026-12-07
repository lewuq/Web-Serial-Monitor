'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowDownToLine, Braces, CircleStop, Copy, Cpu, Eraser, Gauge, GripHorizontal, GripVertical, Hand, Layers3, LineChart, Maximize2, Moon, MoveHorizontal, Pause, Play, Plug, Plus, Radio, RotateCcw, Send, SlidersHorizontal, Sun, TerminalSquare, Trash2, Unplug, Usb, ZoomIn, ZoomOut } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import { Slider } from '@/components/ui/slider';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { alignFields, parseHex, SerialFramer } from '@/lib/serial-data';
import './serial-workspace.css';

type SerialReader = { read: () => Promise<{ value?: Uint8Array; done: boolean }>; cancel: () => Promise<void>; releaseLock: () => void };
type SerialWriter = { write: (data: Uint8Array) => Promise<void>; releaseLock: () => void };
type BrowserSerialPort = { readable: { getReader: () => SerialReader } | null; writable: { getWriter: () => SerialWriter } | null; open: (options: { baudRate: number }) => Promise<void>; close: () => Promise<void> };
type BrowserSerial = { requestPort: () => Promise<BrowserSerialPort> };
declare global { interface Navigator { serial?: BrowserSerial } }
type ModelContext = { registerTool: (tool: { name: string; title: string; description: string; inputSchema: object; annotations: { readOnlyHint: boolean; untrustedContentHint: boolean }; execute: () => unknown }, options?: { signal: AbortSignal }) => void | Promise<void> };
declare global { interface Document { readonly modelContext?: ModelContext } }

type DataPoint = { index: number; values: number[] };
type LogLine = { id: number; time: string; direction: 'RX' | 'TX' | 'SYS'; text: string; rawHex?: string };
type PlotConfig = { id: number; name: string; color: string; field: number };
type ComponentType = 'plot' | 'button' | 'imu' | 'dashboard' | 'gauge' | 'status' | 'slider' | 'pid' | 'readout';
type WorkspaceItem = { id: number; type: ComponentType };
const MAX_POINTS = 600;
const MAX_LOG_LINES = 1200;
const MAX_PENDING_LOGS = 1600;
const PLOT_COLORS = ['#8FC31F', '#00A6A6', '#F4A340', '#B47AE8', '#ED6A5A', '#4C9AFF', '#F2C94C', '#2CCB9B'];
const now = () => new Date().toLocaleTimeString('en-GB', { hour12: false });
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);
const numberPattern = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;
const bytesToHex = (bytes: Uint8Array | readonly number[]) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join(' ');


function flattenNumbers(value: unknown, prefix = '', output: { labels: string[]; values: number[] } = { labels: [], values: [] }) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    output.labels.push(prefix || `Field ${output.labels.length + 1}`);
    output.values.push(value);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => flattenNumbers(item, prefix ? `${prefix}.${index}` : `Field ${index + 1}`, output));
  } else if (value && typeof value === 'object') {
    Object.entries(value).forEach(([key, item]) => flattenNumbers(item, prefix ? `${prefix}.${key}` : key, output));
  }
  return output;
}

function parseSerialFields(line: string) {
  const trimmed = line.trim();
  if (!trimmed) return { values: [] as number[], labels: [] as string[] };
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const jsonResult = flattenNumbers(JSON.parse(trimmed));
      if (jsonResult.values.length) return jsonResult;
    } catch { /* Continue with text parsing. */ }
  }
  const values: number[] = [];
  const labels: string[] = [];
  const keyValue = /([A-Za-z_][\w.-]*)\s*(?:=|:)\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?)/g;
  let context = '';
  let previousEnd = 0;
  let match: RegExpExecArray | null;
  while ((match = keyValue.exec(trimmed)) !== null) {
    const gap = trimmed.slice(previousEnd, match.index);
    const group = gap.match(/([A-Za-z_][\w.-]*)\s*(?:\([^)]*\))?\s*$/);
    if (group) context = group[1].toLowerCase();
    const baseLabel = context ? `${context}.${match[1]}` : match[1];
    let label = baseLabel;
    let suffix = 2;
    while (labels.includes(label)) label = `${baseLabel}.${suffix++}`;
    labels.push(label);
    const value = Number(match[2]);
    values.push(Number.isFinite(value) ? value : NaN);
    previousEnd = keyValue.lastIndex;
  }
  if (values.length) return { values, labels };
  const columns = trimmed.split(/[,;|]/).map((column) => column.trim());
  const numericTokens = columns.length > 1 && columns.every((column) => !column || numberPattern.test(column))
    ? columns
    : trimmed.split(/[\s,;|\t]+/).filter((token) => numberPattern.test(token));
  return { values: numericTokens.map((token) => token && Number.isFinite(Number(token)) ? Number(token) : NaN), labels: numericTokens.map((_, index) => `Field ${index + 1}`) };
}

function LivePlot({ points, plots, windowSize, panOffset, verticalPan, verticalScale, zh, onPanOffset, onVerticalPan, onVerticalScale }: { points: DataPoint[]; plots: PlotConfig[]; windowSize: number; panOffset: number; verticalPan: number; verticalScale:number; zh: boolean; onPanOffset: (value: number) => void; onVerticalPan: (value: number) => void; onVerticalScale:(value:number)=>void }) {
  const shellRef = useRef<HTMLDivElement>(null);
  const resizeRef = useRef<{ axis: 'width' | 'height'; start: number; size: number } | null>(null);
  const heightManuallyResized = useRef(false);
  const [chartHeight,setChartHeight] = useState(320);
  const [chartWidth,setChartWidth] = useState<number|null>(null);
  const [chartSize,setChartSize] = useState({width:1000,height:360});
  useEffect(()=>{const fitHeight=()=>{if(!heightManuallyResized.current)setChartHeight(clamp(Math.round(window.innerHeight*.28),260,360));};fitHeight();window.addEventListener('resize',fitHeight);return()=>window.removeEventListener('resize',fitHeight);},[]);
  useEffect(()=>{const element=shellRef.current;if(!element)return;const observer=new ResizeObserver(([entry])=>{if(!entry)return;setChartSize({width:Math.max(320,Math.round(entry.contentRect.width)),height:Math.max(72,Math.round(entry.contentRect.height))});});observer.observe(element);return()=>observer.disconnect();},[]);
  const wheelRef=useRef({verticalScale,onVerticalScale});
  wheelRef.current={verticalScale,onVerticalScale};
  useEffect(()=>{const element=shellRef.current;if(!element)return;const handleWheel=(event:WheelEvent)=>{event.preventDefault();event.stopPropagation();const current=wheelRef.current;const factor=event.deltaY>0?.84:1.18;const next=clamp(current.verticalScale*factor,.25,4);if(Math.abs(next-current.verticalScale)>.001)current.onVerticalScale(next);};element.addEventListener('wheel',handleWheel,{passive:false,capture:true});return()=>element.removeEventListener('wheel',handleWheel,true);},[]);
  const width = chartSize.width;
  const height = chartSize.height;
  const compactHeight=height<180;
  const padding = compactHeight?{left:48,right:14,top:8,bottom:22}:{left:62,right:20,top:22,bottom:38};
  const dragRef = useRef<{ x: number; y: number; offset: number; verticalPan: number; width: number; height: number } | null>(null);
  const maxOffset = Math.max(0,points.length-Math.min(20,points.length));
  const safeOffset = clamp(panOffset, 0, maxOffset);
  const end = Math.max(0, points.length - safeOffset);
  const start = Math.max(0, end - windowSize);
  const visible = points.slice(start, end);
  const allValues = visible.flatMap((point) => plots.map((plot) => point.values[plot.field])).filter(Number.isFinite);
  const rawMin = allValues.length ? Math.min(...allValues) : -1;
  const rawMax = allValues.length ? Math.max(...allValues) : 1;
  const margin = Math.max((rawMax - rawMin) * 0.08, 0.5);
  const baseRange = Math.max(rawMax - rawMin + margin * 2, 1);
  const range = baseRange/clamp(verticalScale,.25,4);
  const min = (rawMin+rawMax)/2-range/2+verticalPan;
  const max = min + range;
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const yTicks = Array.from({ length: 5 }, (_, index) => max - (range * index) / 4);
  const xTicks = Array.from({ length: 6 }, (_, index) => visible[Math.min(visible.length - 1, Math.round((Math.max(visible.length - 1, 0) * index) / 5))]?.index ?? 0);
  const paths = plots.map((plot) => {
    const valid = visible.map((point, position) => ({ point, position })).filter(({ point }) => Number.isFinite(point.values[plot.field]));
    const path = valid.map(({ point, position }, index) => {
      const x = padding.left + (position / Math.max(visible.length - 1, 1)) * plotWidth;
      const y = padding.top + ((max - point.values[plot.field]) / range) * plotHeight;
      const continues = index > 0 && valid[index - 1].position === position - 1;
      return `${continues ? 'L' : 'M'} ${x.toFixed(1)} ${y.toFixed(1)}`;
    }).join(' ');
    return { ...plot, path };
  });
  return <div ref={shellRef} className="sm-plot-shell" style={{height:chartHeight,width:chartWidth??'100%',maxWidth:'100%'}} aria-label="Interactive live serial data plot"
    onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); dragRef.current = { x: event.clientX, y: event.clientY, offset: safeOffset, verticalPan, width: event.currentTarget.clientWidth, height: event.currentTarget.clientHeight }; }}
    onPointerMove={(event) => { if (!dragRef.current) return; const deltaX = event.clientX - dragRef.current.x; const deltaY = event.clientY - dragRef.current.y; onPanOffset(clamp(Math.round(dragRef.current.offset + (deltaX / Math.max(dragRef.current.width, 1)) * windowSize), 0, maxOffset)); onVerticalPan(dragRef.current.verticalPan + (deltaY / Math.max(dragRef.current.height, 1)) * range); }}
    onPointerUp={() => { dragRef.current = null; }} onPointerCancel={() => { dragRef.current = null; }}>
    <svg className="sm-chart-svg" viewBox={`0 0 ${width} ${height}`} role="img">
      {yTicks.map((tick, index) => { const y = padding.top + (index * plotHeight) / 4; return <g key={`y-${index}`}><line x1={padding.left} x2={width-padding.right} y1={y} y2={y} className="sm-grid-line"/><text x={padding.left-10} y={y+4} className="sm-axis-label" textAnchor="end">{tick.toFixed(Math.abs(tick)<10?2:1)}</text></g>; })}
      {xTicks.map((tick, index) => { const x = padding.left + (index * plotWidth) / 5; return <g key={`x-${index}`}><line y1={padding.top} y2={height-padding.bottom} x1={x} x2={x} className="sm-grid-line"/><text x={x} y={height-13} className="sm-axis-label" textAnchor="middle">{tick}</text></g>; })}
      <line x1={padding.left} x2={padding.left} y1={padding.top} y2={height-padding.bottom} className="sm-axis-line"/><line x1={padding.left} x2={width-padding.right} y1={height-padding.bottom} y2={height-padding.bottom} className="sm-axis-line"/>
      {paths.map((item) => <path key={item.id} d={item.path} fill="none" stroke={item.color} strokeWidth="2.35" vectorEffect="non-scaling-stroke"/>)}
    </svg>
    <div className="sm-plot-gesture"><Hand size={13}/><span>{zh?'拖拽平移 · 滚轮纵向缩放':'Drag to pan · Wheel scales Y axis'}</span><b>Y {Math.round(verticalScale*100)}%</b></div>
    {(!visible.length || !plots.length) && <div className="sm-plot-empty"><Activity size={24}/><span>{plots.length ? (zh?'连接设备或运行演示':'Connect a device or run the demo') : (zh?'添加曲线以显示数据':'Add a plot to visualize incoming data')}</span></div>}
    <div className="sm-height-resizer" role="separator" aria-orientation="horizontal" aria-label={zh?'调整绘图高度':'Resize plot height'} title={zh?'上下拖动调整高度，双击恢复自适应':'Drag vertically to resize height; double-click to fit'} onDoubleClick={(event)=>{event.stopPropagation();heightManuallyResized.current=false;setChartHeight(clamp(Math.round(window.innerHeight*.28),260,360));}} onPointerDown={(event)=>{event.stopPropagation();heightManuallyResized.current=true;event.currentTarget.setPointerCapture(event.pointerId);resizeRef.current={axis:'height',start:event.clientY,size:chartHeight};}} onPointerMove={(event)=>{event.stopPropagation();const resize=resizeRef.current;if(!resize||resize.axis!=='height')return;setChartHeight(clamp(resize.size+event.clientY-resize.start,260,680));}} onPointerUp={(event)=>{event.stopPropagation();resizeRef.current=null;}} onPointerCancel={()=>{resizeRef.current=null;}}><GripHorizontal size={16}/><span>{zh?'上下调整高度':'Resize height'}</span></div>
    <div className="sm-width-resizer" role="separator" aria-orientation="vertical" aria-label={zh?'调整绘图宽度':'Resize plot width'} title={zh?'左右拖动调整宽度，双击恢复自适应':'Drag horizontally to resize width; double-click to fit'} onDoubleClick={(event)=>{event.stopPropagation();setChartWidth(null);}} onPointerDown={(event)=>{event.stopPropagation();event.currentTarget.setPointerCapture(event.pointerId);resizeRef.current={axis:'width',start:event.clientX,size:shellRef.current?.getBoundingClientRect().width??720};}} onPointerMove={(event)=>{event.stopPropagation();const resize=resizeRef.current;if(!resize||resize.axis!=='width')return;const available=shellRef.current?.parentElement?.clientWidth??1600;setChartWidth(clamp(resize.size+event.clientX-resize.start,360,available));}} onPointerUp={(event)=>{event.stopPropagation();resizeRef.current=null;}} onPointerCancel={()=>{resizeRef.current=null;}}><GripVertical size={15}/></div>
  </div>;
}

function GaugeDemo({ value, min, max, unit, zh }: { value:number|null; min:number; max:number; unit:string; zh:boolean }) {
  const normalized = value===null?0:clamp((value-min)/Math.max(max-min,Number.EPSILON),0,1)*100;
  const circumference = 251.3;
  return <div className="sm-gauge-demo"><svg viewBox="0 0 100 100" aria-label={`${zh?'仪表值':'Gauge value'} ${value===null?'—':value}`}><circle cx="50" cy="50" r="40" className="track"/><circle cx="50" cy="50" r="40" className="value" strokeDasharray={circumference} strokeDashoffset={circumference*(1-normalized/100)}/></svg><div><strong>{value===null?'—':value.toFixed(2)}</strong><span>{unit|| (zh?'未设置单位':'No unit')}</span></div></div>;
}

const EULER_AXIS_ALIASES = [['roll','phi'],['pitch','theta'],['yaw','heading','psi']];
const orientationFieldAxis = (name:string) => name.replace(/([a-z])([A-Z])/g,'$1.$2').toLowerCase().replace(/[._\s-](deg|rad|degrees|radians)$/,'').split(/[._\s-]+/).at(-1)||'';

function TelemetryImuPanel({ latest, detectedFields, zh, compact=false }: { latest:number[]; detectedFields:string[]; zh:boolean; compact?:boolean }) {
  const [fields,setFields]=useState<string[]>(['','','']);
  const [angleUnit,setAngleUnit]=useState<'deg'|'rad'>('deg');
  const [scale,setScale]=useState(1);
  const bodyRef=useRef<HTMLDivElement>(null);
  const [fitScale,setFitScale]=useState(1);
  useEffect(()=>{if(!detectedFields.length){setFields(['','','']);return;}setFields((current)=>current.map((field,index)=>{if(field&&detectedFields.includes(field))return field;const aliases=EULER_AXIS_ALIASES[index];return detectedFields.find((name)=>name.toLowerCase()===`euler.${aliases[0]}`)||detectedFields.find((name)=>aliases.includes(orientationFieldAxis(name)))||'';}));},[detectedFields]);
  useEffect(()=>{const body=bodyRef.current;if(!body||!compact)return;const observer=new ResizeObserver(([entry])=>{if(!entry)return;const{width,height}=entry.contentRect;const wide=width>=520;const sceneWidth=wide?width-Math.min(300,width*.42)-20:width;const sceneHeight=wide?height:height*.55;setFitScale(clamp(Math.min(sceneWidth/180,sceneHeight/170),.75,2.1));});observer.observe(body);return()=>observer.disconnect();},[compact]);
  const boundAngles=fields.map((field)=>{const index=detectedFields.indexOf(field);return index>=0&&Number.isFinite(latest[index])?latest[index]*(angleUnit==='rad'?180/Math.PI:1):null;});
  const angles=boundAngles.map((value)=>value??0);
  const [roll,pitch,yaw]=angles;
  const [smoothAngles,setSmoothAngles]=useState([0,0,0]);
  const previousAngles=useRef<{key:string;raw:number[];continuous:number[]}>({key:'',raw:[0,0,0],continuous:[0,0,0]});
  const bindingKey=`${fields.join('\u0000')}:${angleUnit}:${boundAngles.map((value)=>value===null?'0':'1').join('')}`;
  useEffect(()=>{const previous=previousAngles.current;const raw=[roll,pitch,yaw];const continuous=raw.map((angle,index)=>{if(previous.key!==bindingKey)return angle;const delta=((angle-previous.raw[index]+180)%360+360)%360-180;return previous.continuous[index]+delta;});previousAngles.current={key:bindingKey,raw,continuous};setSmoothAngles(continuous);},[roll,pitch,yaw,bindingKey]);
  const zoomTools=<div className="sm-imu-tools"><button onClick={()=>setScale((value)=>clamp(value-.1,.55,1.65))} aria-label={zh?'缩小 IMU':'Zoom out IMU'}><ZoomOut size={14}/></button><b>{Math.round(scale*100)}%</b><button onClick={()=>setScale((value)=>clamp(value+.1,.55,1.65))} aria-label={zh?'放大 IMU':'Zoom in IMU'}><ZoomIn size={14}/></button><button onClick={()=>setScale(1)} aria-label={zh?'重置 IMU 缩放':'Reset IMU zoom'}><Maximize2 size={14}/></button></div>;
  return <article className={`sm-workspace-imu ${compact?'compact':''}`}>
    <div className="sm-workspace-imu-head"><div><span>IMU</span><strong>{zh?'三轴欧拉角姿态':'3-axis Euler orientation'}</strong></div>{!compact&&zoomTools}</div>
    <div ref={bodyRef} className="sm-workspace-imu-body"><div className="sm-cube-scene sm-workspace-cube"><div className="sm-cube" style={{transform:`scale(${scale*fitScale}) rotateY(${smoothAngles[2]}deg) rotateX(${-smoothAngles[1]}deg) rotateZ(${smoothAngles[0]}deg)`}}><div className="front">FRONT</div><div className="back">BACK</div><div className="right">X+</div><div className="left">X−</div><div className="top">Z+</div><div className="bottom">Z−</div></div><div className="sm-axis-key"><i className="x">X</i><i className="y">Y</i><i className="z">Z</i></div></div><div className="sm-euler-bindings">{compact&&zoomTools}<label className="sm-angle-unit"><span>{zh?'输入角度单位':'Input angle unit'}</span><select value={angleUnit} onChange={(event)=>setAngleUnit(event.target.value as 'deg'|'rad')} aria-label={zh?'输入角度单位':'Input angle unit'}><option value="deg">{zh?'角度 (°)':'Degrees (°)'}</option><option value="rad">{zh?'弧度 (rad)':'Radians (rad)'}</option></select></label>{['Roll','Pitch','Yaw'].map((axis,index)=><label key={axis}><span>{zh?['横滚','俯仰','偏航'][index]:axis}<b>{boundAngles[index]===null?'—':`${angles[index].toFixed(1)}°`}</b></span><select value={fields[index]} onChange={(event)=>setFields((current)=>current.map((field,fieldIndex)=>fieldIndex===index?event.target.value:field))} disabled={!detectedFields.length}><option value="">{zh?'选择角度字段':'Select angle field'}</option>{detectedFields.map((field)=><option key={`${axis}-${field}`} value={field}>{field}</option>)}</select></label>)}</div></div>
    {!compact&&<div className="sm-imu-resize-note">{zh?'拖动右下角可调整组件尺寸':'Drag the bottom-right corner to resize this component'}</div>}
  </article>;
}

const COMPONENT_TYPES: ComponentType[] = ['plot','button','imu','dashboard','gauge','status','slider','pid','readout'];

const componentName = (type: ComponentType, zh: boolean) => ({
  plot: zh?'实时曲线':'Live plot', button: zh?'命令按钮':'Command button', imu: zh?'3D 姿态':'3D orientation', dashboard: zh?'遥测仪表盘':'Telemetry dashboard',
  gauge: zh?'径向仪表':'Radial gauge', status: zh?'状态指示器':'Status indicator', slider: zh?'设定值滑块':'Setpoint slider',
  pid: zh?'PID 控制器':'PID controller', readout: zh?'数值读数':'Numeric readout',
}[type]);

function ComponentGlyph({type}:{type:ComponentType}) {
  if(type==='plot')return <LineChart size={15}/>;
  if(type==='imu')return <Activity size={15}/>;
  if(type==='dashboard'||type==='gauge')return <Gauge size={15}/>;
  if(type==='status')return <Radio size={15}/>;
  if(type==='slider'||type==='pid')return <SlidersHorizontal size={15}/>;
  if(type==='readout')return <Braces size={15}/>;
  return <Cpu size={15}/>;
}

function ComponentPalette({zh,atCapacity,onDragStart,onAdd}:{zh:boolean;atCapacity:boolean;onDragStart:(event:import('react').DragEvent<HTMLButtonElement>,type:ComponentType)=>void;onAdd:(type:ComponentType)=>void}) {
  return <div className="sm-component-palette"><div className="sm-section-row"><p className="sm-eyebrow">{zh?'组件库':'Components'}</p><span>3 MAX</span></div><p className="sm-channel-help">{atCapacity?(zh?'已达到 3 个组件上限':'Three-component limit reached'):(zh?'拖动到右侧，或单击添加。':'Drag right, or click to add.')}</p><div className="sm-palette-list">{COMPONENT_TYPES.map((type)=><button key={type} draggable={!atCapacity} disabled={atCapacity} onDragStart={(event)=>onDragStart(event,type)} onClick={()=>onAdd(type)} title={atCapacity?(zh?'请先移除一个组件':'Remove a component first'):(zh?'拖动或单击添加':'Drag or click to add')}><GripVertical size={14}/><i><ComponentGlyph type={type}/></i><span>{componentName(type,zh)}</span><Plus size={13}/></button>)}</div></div>;
}

function WorkspaceWidget({item,latest,detectedFields,zh,connected,onRemove,onSendPid,onSendCommand}:{item:WorkspaceItem;latest:number[];detectedFields:string[];zh:boolean;connected:boolean;onRemove:()=>void;onSendPid:(p:number,i:number,d:number)=>Promise<void>;onSendCommand:(command:string)=>Promise<void>}) {
  const [boundFields,setBoundFields]=useState<string[]>([]);
  const [units,setUnits]=useState(['','','']);
  const [range,setRange]=useState([0,100]);
  const [setpoint,setSetpoint]=useState([64]);
  const [sliderCommand,setSliderCommand]=useState('SET_TARGET {value}');
  const [highCommand,setHighCommand]=useState('OUTPUT HIGH');
  const [lowCommand,setLowCommand]=useState('OUTPUT LOW');
  const [pid,setPid]=useState({p:[0.8],i:[0.15],d:[0.04]});
  useEffect(()=>{if(!detectedFields.length)return;setBoundFields((current)=>{const next=[...current];for(let i=0;i<3;i++)if(!next[i]||!detectedFields.includes(next[i]))next[i]=detectedFields[i]??'';return next;});},[detectedFields]);
  const valueFor=(field:string)=>{const index=detectedFields.indexOf(field);return index>=0&&Number.isFinite(latest[index])?latest[index]:null;};
  const fieldSelector=(index:number,label:string)=><label className="sm-widget-field"><span>{label}</span><select disabled={!detectedFields.length} value={boundFields[index]??''} onChange={(event)=>setBoundFields((current)=>current.map((field,fieldIndex)=>fieldIndex===index?event.target.value:field))}><option value="">{zh?'选择字段':'Select field'}</option>{detectedFields.map((field)=><option key={`${index}-${field}`} value={field}>{field}</option>)}</select></label>;
  const commandInput=(value:string,onChange:(value:string)=>void)=><Input value={value} onChange={(event)=>onChange(event.target.value)} aria-label={zh?'串口命令模板':'Serial command template'}/>;
  return <article className={`sm-console-widget type-${item.type}`}><header><div><i><ComponentGlyph type={item.type}/></i><strong>{componentName(item.type,zh)}</strong></div><button className="sm-widget-remove" onClick={onRemove}>{zh?'移除':'Remove'}</button></header><div className="sm-console-widget-body">
    {item.type==='button'&&<div className="sm-command-widget"><label>{zh?'高电平命令':'High command'}{commandInput(highCommand,setHighCommand)}</label><Button disabled={!connected||!highCommand.trim()} onClick={()=>void onSendCommand(highCommand)}><Send size={14}/>{zh?'发送 HIGH':'Send HIGH'}</Button><label>{zh?'低电平命令':'Low command'}{commandInput(lowCommand,setLowCommand)}</label><Button variant="outline" disabled={!connected||!lowCommand.trim()} onClick={()=>void onSendCommand(lowCommand)}><Send size={14}/>{zh?'发送 LOW':'Send LOW'}</Button></div>}
    {item.type==='imu'&&<TelemetryImuPanel latest={latest} detectedFields={detectedFields} zh={zh} compact/>}
    {item.type==='dashboard'&&<div className="sm-control-metrics">{[0,1,2].map((index)=>{const value=valueFor(boundFields[index]??'');return <div key={index}>{fieldSelector(index,zh?`字段 ${index+1}`:`Field ${index+1}`)}<strong>{value===null?'—':`${value.toFixed(3)}${units[index]?` ${units[index]}`:''}`}</strong><Input value={units[index]} onChange={(event)=>setUnits((current)=>current.map((unit,unitIndex)=>unitIndex===index?event.target.value:unit))} placeholder={zh?'单位（可选）':'Unit (optional)'}/></div>})}</div>}
    {item.type==='gauge'&&<div className="sm-bound-gauge">{fieldSelector(0,zh?'数值字段':'Numeric field')}<div className="sm-gauge-range"><label>{zh?'最小值':'Min'}<Input type="number" value={range[0]} onChange={(event)=>setRange(([_,max])=>[Number(event.target.value),max])}/></label><label>{zh?'最大值':'Max'}<Input type="number" value={range[1]} onChange={(event)=>setRange(([min])=>[min,Number(event.target.value)])}/></label><label>{zh?'单位':'Unit'}<Input value={units[0]} onChange={(event)=>setUnits((current)=>[event.target.value,...current.slice(1)])}/></label></div><GaugeDemo value={valueFor(boundFields[0]??'')} min={range[0]} max={range[1]} unit={units[0]} zh={zh}/></div>}
    {item.type==='status'&&<div className="sm-status-demo"><span className={connected?'on':''}/><div><strong>{connected?(zh?'串口已连接':'Serial connected'):(zh?'串口未连接':'Serial disconnected')}</strong><small>{connected?(zh?'正在读取设备数据':'Reading device data'):(zh?'连接串口后显示实时状态':'Connect a device to receive data')}</small></div></div>}
    {item.type==='slider'&&<div className="sm-slider-demo"><div><span>{zh?'目标值':'Target'}</span><strong>{setpoint[0]??0}</strong></div><Slider value={setpoint} onValueChange={(value)=>setSetpoint(typeof value==='number'?[value]:[...value])} min={0} max={100}/><label>{zh?'命令模板（使用 {value}）':'Command template (use {value})'}{commandInput(sliderCommand,setSliderCommand)}</label><Button disabled={!connected||!sliderCommand.trim()} onClick={()=>void onSendCommand(sliderCommand.replaceAll('{value}',String(setpoint[0]??0)))}><Send size={14}/>{zh?'发送设定值':'Send setpoint'}</Button></div>}
    {item.type==='pid'&&<div className="sm-pid-panel"><div className="sm-pid-controls">{(['p','i','d'] as const).map((term)=><label key={term}><span>{term.toUpperCase()}<b>{(pid[term][0]??0).toFixed(3)}</b></span><Slider value={pid[term]} onValueChange={(value)=>setPid((current)=>({...current,[term]:typeof value==='number'?[value]:[...value]}))} min={0} max={term==='p'?10:2} step={0.001}/></label>)}</div><div className="sm-pid-send"><code>{`PID P=${(pid.p[0]??0).toFixed(3)} I=${(pid.i[0]??0).toFixed(3)} D=${(pid.d[0]??0).toFixed(3)}`}</code><Button size="sm" disabled={!connected} onClick={()=>void onSendPid(pid.p[0]??0,pid.i[0]??0,pid.d[0]??0)}><Send size={14}/>{zh?'发送参数':'Send PID'}</Button></div></div>}
    {item.type==='readout'&&<div className="sm-readout">{fieldSelector(0,zh?'数值字段':'Numeric field')}<strong>{valueFor(boundFields[0]??'')?.toFixed(6)??'—'}</strong><label>{zh?'单位（可选）':'Unit (optional)'}<Input value={units[0]} onChange={(event)=>setUnits((current)=>[event.target.value,...current.slice(1)])}/></label></div>}
  </div></article>;
}

function PlotWorkspaceWidget({points,plots,detectedFields,plotWindow,panOffset,verticalPan,plotPaused,resetKey,zh,onPanOffset,onVerticalPan,onTogglePlotPaused,onResetView,onClearPlot,onRemove}:{points:DataPoint[];plots:PlotConfig[];detectedFields:string[];plotWindow:number;panOffset:number;verticalPan:number;plotPaused:boolean;resetKey:number;zh:boolean;onPanOffset:(value:number|((current:number)=>number))=>void;onVerticalPan:(value:number)=>void;onTogglePlotPaused:()=>void;onResetView:()=>void;onClearPlot:()=>void;onRemove:()=>void}) {
  const maxPanOffset=Math.max(0,points.length-Math.min(20,points.length));
  const timelinePosition=maxPanOffset===0?1:maxPanOffset-clamp(panOffset,0,maxPanOffset);
  const [verticalScale,setVerticalScale]=useState(1);
  const adjustVerticalScale=(factor:number)=>setVerticalScale((current)=>clamp(current*factor,.25,4));
  return <article className="sm-console-widget sm-plot-widget type-plot"><header><div><i><LineChart size={15}/></i><strong>{zh?'实时曲线':'Live plot'}</strong></div><button className="sm-widget-remove" onClick={onRemove}>{zh?'移除':'Remove'}</button></header><div className="sm-plot-toolbar"><div className="sm-legend">{plots.length?plots.map((plot)=><span key={plot.id}><i style={{background:plot.color}}/>{detectedFields[plot.field]||(zh?`字段 ${plot.field+1}`:`Field ${plot.field+1}`)}</span>):<span>{zh?'没有活动曲线':'No active plots'}</span>}</div><div className="sm-plot-controls"><span>{zh?`${Math.min(plotWindow,points.length||plotWindow)} 个样本窗口`:`${Math.min(plotWindow,points.length||plotWindow)} sample window`}</span><Button variant="ghost" size="sm" className="sm-plot-pause-control" onClick={onTogglePlotPaused}>{plotPaused?<Play size={14}/>:<Pause size={14}/>} {plotPaused?(zh?'继续':'Resume'):(zh?'暂停':'Pause')}</Button><Button variant="ghost" size="icon-sm" aria-label={zh?'纵向放大':'Zoom in vertically'} onClick={()=>adjustVerticalScale(1.2)}><ZoomIn size={15}/></Button><Button variant="ghost" size="icon-sm" aria-label={zh?'纵向缩小':'Zoom out vertically'} onClick={()=>adjustVerticalScale(1/1.2)}><ZoomOut size={15}/></Button><Button variant="ghost" size="icon-sm" aria-label={zh?'纵向适配数据':'Fit vertical range'} onClick={()=>{setVerticalScale(1);onVerticalPan(0);}}><Maximize2 size={15}/></Button><Button variant="ghost" size="icon-sm" title={zh?'清空绘图':'Clear plot'} aria-label={zh?'清空绘图':'Clear plot'} onClick={onClearPlot}><Eraser size={15}/></Button><Button variant="ghost" size="icon-sm" title={zh?'恢复默认视图':'Restore default view'} aria-label={zh?'恢复默认视图':'Restore default view'} onClick={()=>{onResetView();setVerticalScale(1);}}><RotateCcw size={15}/></Button></div></div><LivePlot key={resetKey} points={points} plots={plots} windowSize={plotWindow} panOffset={panOffset} verticalPan={verticalPan} verticalScale={verticalScale} zh={zh} onPanOffset={(value)=>onPanOffset(value)} onVerticalPan={onVerticalPan} onVerticalScale={setVerticalScale}/><div className="sm-range-bar"><MoveHorizontal size={14}/><span>{zh?'历史':'History'}</span><input aria-label={zh?'绘图时间位置，左侧历史，右侧实时':'Plot timeline, history on the left and live on the right'} aria-valuetext={panOffset===0?(zh?'实时':'Live'):(zh?`落后实时 ${panOffset} 个样本`:`${panOffset} samples behind live`)} type="range" min="0" max={Math.max(1,maxPanOffset)} value={timelinePosition} onChange={(event)=>onPanOffset(Math.max(0,maxPanOffset-Number(event.target.value)))}/><button aria-label={panOffset===0?(zh?'当前为实时视图':'Live view'):(zh?'返回实时视图':'Return to live view')} onClick={()=>onPanOffset(0)} disabled={panOffset===0}>Live</button></div></article>;
}

function TelemetryControlConsole({items,latest,points,plots,detectedFields,plotWindow,panOffset,verticalPan,plotPaused,resetKey,zh,connected,toolbarActions,onDrop,onRemove,onSendPid,onSendCommand,onPanOffset,onVerticalPan,onTogglePlotPaused,onResetView,onClearPlot}:{items:WorkspaceItem[];latest:number[];points:DataPoint[];plots:PlotConfig[];detectedFields:string[];plotWindow:number;panOffset:number;verticalPan:number;plotPaused:boolean;resetKey:number;zh:boolean;connected:boolean;toolbarActions:import('react').ReactNode;onDrop:(event:import('react').DragEvent<HTMLElement>)=>void;onRemove:(id:number)=>void;onSendPid:(p:number,i:number,d:number)=>Promise<void>;onSendCommand:(command:string)=>Promise<void>;onPanOffset:(value:number|((current:number)=>number))=>void;onVerticalPan:(value:number)=>void;onTogglePlotPaused:()=>void;onResetView:()=>void;onClearPlot:()=>void}) {
  const renderItem=(item:WorkspaceItem)=>item.type==='plot'?<PlotWorkspaceWidget key={item.id} points={points} plots={plots} detectedFields={detectedFields} plotWindow={plotWindow} panOffset={panOffset} verticalPan={verticalPan} plotPaused={plotPaused} resetKey={resetKey} zh={zh} onPanOffset={onPanOffset} onVerticalPan={onVerticalPan} onTogglePlotPaused={onTogglePlotPaused} onResetView={onResetView} onClearPlot={onClearPlot} onRemove={()=>onRemove(item.id)}/>:<WorkspaceWidget key={item.id} item={item} latest={latest} detectedFields={detectedFields} zh={zh} connected={connected} onRemove={()=>onRemove(item.id)} onSendPid={onSendPid} onSendCommand={onSendCommand}/>;
  const layoutKey=`layout-${items.map((item)=>item.id).join('-')}`;
  return <section className={`sm-control-console count-${items.length}`} onDragOver={(event)=>{event.preventDefault();event.dataTransfer.dropEffect=items.length<3?'copy':'none';}} onDrop={onDrop}><div className="sm-control-console-head"><div><Layers3 size={16}/><div><strong>{zh?'遥测控制台':'Telemetry console'}</strong><span>{zh?`${items.length}/3 个组件 · 拖动分隔线调整布局`:`${items.length}/3 components · Drag dividers to resize`}</span></div></div><div className="sm-console-head-actions">{toolbarActions}</div></div><div className="sm-dynamic-layout">
    {!items.length&&<div className="sm-control-console-empty"><GripHorizontal size={20}/><span>{zh?'从左侧拖入绘图或控制组件':'Drag a plot or control component from the left'}</span></div>}
    {items.length===1&&<div className="sm-single-panel">{renderItem(items[0])}</div>}
    {items.length===2&&<ResizablePanelGroup key={layoutKey} orientation="horizontal"><ResizablePanel id={`component-${items[0].id}`} defaultSize="50%" minSize="28%"><div className="sm-resizable-panel">{renderItem(items[0])}</div></ResizablePanel><ResizableHandle withHandle className="sm-column-resize-handle" aria-label={zh?'左右拖动调整组件宽度':'Drag horizontally to resize components'}/><ResizablePanel id={`component-${items[1].id}`} defaultSize="50%" minSize="28%"><div className="sm-resizable-panel">{renderItem(items[1])}</div></ResizablePanel></ResizablePanelGroup>}
    {items.length===3&&<ResizablePanelGroup key={layoutKey} orientation="horizontal"><ResizablePanel id={`component-${items[0].id}`} defaultSize="58%" minSize="30%"><div className="sm-resizable-panel">{renderItem(items[0])}</div></ResizablePanel><ResizableHandle withHandle className="sm-column-resize-handle" aria-label={zh?'左右拖动调整组件宽度':'Drag horizontally to resize components'}/><ResizablePanel id="component-stack" defaultSize="42%" minSize="28%"><ResizablePanelGroup orientation="vertical"><ResizablePanel id={`component-${items[1].id}`} defaultSize="50%" minSize="25%"><div className="sm-resizable-panel">{renderItem(items[1])}</div></ResizablePanel><ResizableHandle withHandle className="sm-stack-resize-handle sm-compact-resize-handle" aria-label={zh?'上下拖动调整组件高度':'Drag vertically to resize components'}/><ResizablePanel id={`component-${items[2].id}`} defaultSize="50%" minSize="25%"><div className="sm-resizable-panel">{renderItem(items[2])}</div></ResizablePanel></ResizablePanelGroup></ResizablePanel></ResizablePanelGroup>}
  </div></section>;
}

export default function SerialWorkspace() {
  const [baudRate,setBaudRate] = useState(115200);
  const [connected,setConnected] = useState(false);
  const [connecting,setConnecting] = useState(false);
  const [disconnecting,setDisconnecting] = useState(false);
  const [droppedLogs,setDroppedLogs] = useState(0);
  const [demo,setDemo] = useState(false);
  const [plotPaused,setPlotPaused] = useState(false);
  const [plotResetKey,setPlotResetKey] = useState(0);
  const [terminalPaused,setTerminalPaused] = useState(false);
  const [autoScroll,setAutoScroll] = useState(true);
  const [darkMode,setDarkMode] = useState(true);
  const [language,setLanguage] = useState<'en'|'zh'>('en');
  const [receiveEncoding,setReceiveEncoding] = useState<'utf-8'|'gbk'>('utf-8');
  const [displayFormat,setDisplayFormat] = useState<'text'|'hex'>('text');
  const [sendFormat,setSendFormat] = useState<'text'|'hex'>('text');
  const [copied,setCopied] = useState(false);
  const [browserSupported,setBrowserSupported] = useState(false);
  const [points,setPoints] = useState<DataPoint[]>([]);
  const [liveValues,setLiveValues] = useState<number[]>([]);
  const [detectedFields,setDetectedFields] = useState<string[]>([]);
  const [plots,setPlots] = useState<PlotConfig[]>([{id:1,name:'Plot 1',color:PLOT_COLORS[0],field:0},{id:2,name:'Plot 2',color:PLOT_COLORS[1],field:1},{id:3,name:'Plot 3',color:PLOT_COLORS[2],field:2}]);
  const [logs,setLogs] = useState<LogLine[]>([{id:1,time:'--:--:--',direction:'SYS',text:'Ready. Integer, decimal, scientific, labeled, and JSON numeric data are supported.'}]);
  const [liveFragment,setLiveFragment] = useState('');
  const [liveFragmentHex,setLiveFragmentHex] = useState('');
  const [message,setMessage] = useState('');
  const [bytesReceived,setBytesReceived] = useState(0);
  const [error,setError] = useState('');
  const [plotWindow,setPlotWindow] = useState(120);
  const [panOffset,setPanOffset] = useState(0);
  const [verticalPan,setVerticalPan] = useState(0);
  const [workspaceItems,setWorkspaceItems] = useState<WorkspaceItem[]>([{id:1,type:'plot'}]);
  const portRef = useRef<BrowserSerialPort|null>(null);
  const connectPendingRef = useRef(false);
  const serialWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  const terminalGenerationRef = useRef(0);
  const readerRef = useRef<SerialReader|null>(null);
  const readTaskRef = useRef<Promise<void>|null>(null);
  const stoppingRef = useRef(false);
  const mountedRef = useRef(false);
  const pointIndex = useRef(0);
  const partialLine = useRef('');
  const framerRef = useRef(new SerialFramer());
  const receiveEncodingRef = useRef<'utf-8'|'gbk'>('utf-8');
  const lastFragment = useRef('');
  const lastFragmentHex = useRef('');
  const plotPausedRef = useRef(false);
  const terminalPausedRef = useRef(false);
  const terminalRef = useRef<HTMLDivElement>(null);
  const demoTimerRef = useRef<number|null>(null);
  const demoRunningRef = useRef(false);
  const nextPlotId = useRef(4);
  const nextWorkspaceId = useRef(2);
  const pendingLogsRef = useRef<LogLine[]>([]);
  const pendingPointsRef = useRef<DataPoint[]>([]);
  const pendingLatestRef = useRef<number[]|null>(null);
  const detectedFieldsRef = useRef<string[]>([]);

  const clearPlotData=useCallback(()=>{pendingPointsRef.current=[];pointIndex.current=0;setPoints([]);},[]);
  const resetPlotView=useCallback(()=>{setPlotWindow(120);setPanOffset(0);setVerticalPan(0);setPlotResetKey((key)=>key+1);},[]);
  useEffect(()=>{plotPausedRef.current=plotPaused;},[plotPaused]);
  useEffect(()=>{terminalPausedRef.current=terminalPaused;},[terminalPaused]);
  useEffect(()=>{receiveEncodingRef.current=receiveEncoding;},[receiveEncoding]);
  useEffect(()=>{setBrowserSupported(Boolean(navigator.serial));},[]);
  useEffect(()=>{const handlePageShow=(event:PageTransitionEvent)=>{if(event.persisted){clearPlotData();resetPlotView();}};window.addEventListener('pageshow',handlePageShow);return()=>window.removeEventListener('pageshow',handlePageShow);},[clearPlotData,resetPlotView]);
  useEffect(()=>{document.documentElement.lang=language==='zh'?'zh-CN':'en';setLogs((current)=>current.map((line)=>line.id===1?{...line,text:language==='zh'?'已就绪。支持整数、小数、科学计数法、带标签数值和 JSON 数值数据。':'Ready. Integer, decimal, scientific, labeled, and JSON numeric data are supported.'}:line));},[language]);
  const appendLog = useCallback((direction: LogLine['direction'], text: string, rawHex?: string) => {
    const pending = pendingLogsRef.current;
    pending.push({ id: Date.now() + Math.random(), time: now(), direction, text, rawHex });
    if (pending.length > MAX_PENDING_LOGS) {
      pending.shift();
      setDroppedLogs((count) => count + 1);
    }
  }, []);
  const ingestLine = useCallback((line: string) => {
    const parsed = parseSerialFields(line);
    if (!parsed.values.some(Number.isFinite)) return;
    const { fields, values } = alignFields(detectedFieldsRef.current, parsed.labels, parsed.values);
    if (fields !== detectedFieldsRef.current) {
      detectedFieldsRef.current = fields;
      setDetectedFields(fields);
    }
    pendingLatestRef.current = values;
    if (plotPausedRef.current) return;
    pointIndex.current += 1;
    const pending = pendingPointsRef.current;
    pending.push({ index: pointIndex.current, values });
    if (pending.length > MAX_POINTS) pending.shift();
  }, []);
  useEffect(()=>{const timer=window.setInterval(()=>{if(!terminalPausedRef.current&&pendingLogsRef.current.length){const generation=terminalGenerationRef.current;const batch=pendingLogsRef.current.splice(0);setLogs((current)=>generation===terminalGenerationRef.current?[...current,...batch].slice(-MAX_LOG_LINES):current);}if(pendingLatestRef.current){setLiveValues(pendingLatestRef.current);pendingLatestRef.current=null;}if(pendingPointsRef.current.length){const batch=pendingPointsRef.current.splice(0);setPoints((current)=>[...current,...batch].slice(-MAX_POINTS));setPanOffset((offset)=>offset>0?offset+batch.length:0);}const fragment=partialLine.current.slice(-4096);const fragmentHex=bytesToHex(framerRef.current.fragment);if(!terminalPausedRef.current&&(fragment!==lastFragment.current||fragmentHex!==lastFragmentHex.current)){lastFragment.current=fragment;lastFragmentHex.current=fragmentHex;setLiveFragment(fragment);setLiveFragmentHex(fragmentHex);}},80);return()=>window.clearInterval(timer);},[]);

  const closePort = useCallback(async (port: BrowserSerialPort, message: string) => {
    try {
      await serialWriteQueueRef.current;
      await port.close();
    } catch (closeError) {
      if (port.readable || port.writable) {
        setError(closeError instanceof Error ? closeError.message : 'Could not close the serial port.');
        return;
      }
    }
    if (portRef.current === port) {
      portRef.current = null;
      setConnected(false);
      appendLog('SYS', message);
    }
  }, [appendLog]);

  const readLoop = useCallback(async (port: BrowserSerialPort) => {
    const framer = framerRef.current;
    const decode = (bytes: readonly number[]) => new TextDecoder(receiveEncodingRef.current).decode(Uint8Array.from(bytes));
    try {
      while (!stoppingRef.current && port.readable) {
        const stream = port.readable;
        const reader = stream.getReader();
        readerRef.current = reader;
        try {
          while (!stoppingRef.current) {
            const { value, done } = await reader.read();
            if (done) return;
            if (!value) continue;
            setBytesReceived((total) => total + value.byteLength);
            framer.push(value, (bytes, complete) => {
              const text = decode(bytes).replace(/[\r\n]+$/, '');
              appendLog('RX', text, bytesToHex(bytes));
              if (complete) ingestLine(text);
            });
            partialLine.current = decode(framer.fragment);
          }
        } catch (readError) {
          if (stoppingRef.current) return;
          if (!port.readable || port.readable === stream) throw readError;
          setError(readError instanceof Error ? readError.message : 'Serial read failed.');
          const interrupted = framer.clear();
          if (interrupted.length) appendLog('RX', decode(interrupted), bytesToHex(interrupted));
        } finally {
          reader.releaseLock();
          readerRef.current = null;
        }
      }
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : 'Serial read failed.');
    } finally {
      const bytes = framer.take();
      if (bytes.length) appendLog('RX', decode(bytes), bytesToHex(bytes));
      partialLine.current = '';
      lastFragment.current = '';
      lastFragmentHex.current = '';
      setLiveFragment('');
      setLiveFragmentHex('');
      const message = stoppingRef.current ? 'Disconnected.' : 'Serial connection ended.';
      stoppingRef.current = true;
      await closePort(port, message);
      readTaskRef.current = null;
    }
  }, [appendLog, closePort, ingestLine]);
  const connect = async () => {
    if (connectPendingRef.current || portRef.current) return;
    setError('');
    if (!navigator.serial) {
      setError('Web Serial is unavailable. Use Chrome or Edge over HTTPS or localhost.');
      return;
    }
    connectPendingRef.current = true;
    setConnecting(true);
    if (demoRunningRef.current) stopDemo(false);
    try {
      const port = await navigator.serial.requestPort();
      if (!mountedRef.current) return;
      await port.open({ baudRate });
      if (!mountedRef.current) {
        await port.close();
        return;
      }
      framerRef.current = new SerialFramer();
      partialLine.current = '';
      lastFragment.current = '';
      lastFragmentHex.current = '';
      clearPlotData();
      pendingLatestRef.current = null;
      setLiveValues([]);
      setDetectedFields([]);
      detectedFieldsRef.current = [];
      stoppingRef.current = false;
      portRef.current = port;
      setPanOffset(0);
      setConnected(true);
      appendLog('SYS', 'Connected at ' + baudRate + ' baud.');
      readTaskRef.current = readLoop(port);
    } catch (connectError) {
      setError(connectError instanceof Error ? connectError.message : 'Could not open the serial port.');
    } finally {
      connectPendingRef.current = false;
      setConnecting(false);
    }
  };
  const disconnect = useCallback(async () => {
    const port = portRef.current;
    if (!port) return;
    stoppingRef.current = true;
    setDisconnecting(true);
    try {
      const task = readTaskRef.current;
      if (task) {
        await readerRef.current?.cancel();
        await task;
      } else {
        await closePort(port, 'Disconnected.');
      }
    } catch (disconnectError) {
      setError(disconnectError instanceof Error ? disconnectError.message : 'Could not disconnect the serial port.');
    } finally {
      setDisconnecting(false);
    }
  }, [closePort]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void disconnect();
    };
  }, [disconnect]);
  const stopDemo=useCallback((announce=true)=>{demoRunningRef.current=false;if(demoTimerRef.current!==null){window.clearInterval(demoTimerRef.current);demoTimerRef.current=null;}setDemo(false);if(announce)appendLog('SYS','Demo stream stopped.');},[appendLog]);
  const toggleDemo=()=>{if(demoRunningRef.current)return stopDemo();if(connected||connectPendingRef.current)return;demoRunningRef.current=true;setPanOffset(0);setDemo(true);appendLog('SYS','Demo stream started.');demoTimerRef.current=window.setInterval(()=>{if(!demoRunningRef.current)return;const t=Date.now()/720;const text=`accel(m/s^2) x=${(Math.sin(t)*8).toFixed(3)} y=${(Math.cos(t*.72)*7).toFixed(3)} z=${(8.6+Math.sin(t*.45)).toFixed(3)} gyro(rad/s) x=${(Math.sin(t*.4)*2).toFixed(3)} y=${(Math.cos(t*.55)*3).toFixed(3)} z=${(Math.sin(t*.8)*1.5).toFixed(3)} euler(deg) roll=${(Math.sin(t*.32)*55).toFixed(2)} pitch=${(Math.cos(t*.41)*35).toFixed(2)} yaw=${(((t*22)%360)-180).toFixed(2)}`;appendLog('RX',text);ingestLine(text);},120);};
  useEffect(()=>()=>{demoRunningRef.current=false;if(demoTimerRef.current!==null)window.clearInterval(demoTimerRef.current);},[]);
  useEffect(()=>{if(autoScroll&&!terminalPaused)terminalRef.current?.scrollTo({top:terminalRef.current.scrollHeight});},[logs,liveFragment,autoScroll,terminalPaused]);
  useEffect(()=>{if(!document.modelContext?.registerTool)return;const lifecycle=new AbortController();void Promise.resolve(document.modelContext.registerTool({name:'clear_monitor_data',title:'Clear monitor data',description:'Clear plot samples and terminal output.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:false,untrustedContentHint:false},execute:()=>{terminalGenerationRef.current+=1;pendingLogsRef.current=[];pendingPointsRef.current=[];pendingLatestRef.current=null;partialLine.current='';framerRef.current.clear();lastFragment.current='';lastFragmentHex.current='';setLiveFragment('');setLiveFragmentHex('');setPoints([]);setLiveValues([]);setLogs([]);setBytesReceived(0);return{cleared:true};}},{signal:lifecycle.signal})).catch(()=>undefined);return()=>lifecycle.abort();},[]);

  const enqueueSerialWrite=useCallback(async(payload:Uint8Array,logText:string)=>{const targetPort=portRef.current;if(stoppingRef.current||!targetPort?.writable){setError(language==='zh'?'发送前请先连接串口设备。':'Connect a serial device before sending data.');return false;}const operation=serialWriteQueueRef.current.then(async()=>{if(stoppingRef.current||portRef.current!==targetPort||!targetPort.writable)throw new Error(language==='zh'?'串口连接已变化，数据未发送。':'Serial connection changed before the data could be sent.');let writer:SerialWriter|undefined;try{writer=targetPort.writable.getWriter();await writer.write(payload);appendLog('TX',logText,bytesToHex(payload));}finally{writer?.releaseLock();}});serialWriteQueueRef.current=operation.then(()=>undefined,()=>undefined);try{await operation;return true;}catch(sendError){setError(sendError instanceof Error?sendError.message:(language==='zh'?'串口发送失败。':'Serial write failed.'));return false;}},[appendLog,language]);
  const sendMessage=async()=>{const text=message.trim();if(!text)return;let payload:Uint8Array;try{payload=sendFormat==='hex'?parseHex(text):new TextEncoder().encode(`${text}\n`);}catch(sendError){setError(sendError instanceof Error?sendError.message:'Invalid HEX data.');return;}if(await enqueueSerialWrite(payload,sendFormat==='hex'?bytesToHex(payload):text))setMessage((current) => current === message ? '' : current);};
  const sendCommand=async(command:string)=>{const text=command.trim();if(!text)return;await enqueueSerialWrite(new TextEncoder().encode(`${text}\n`),text);};
  const sendPid=async(p:number,i:number,d:number)=>{const command=`PID P=${p.toFixed(3)} I=${i.toFixed(3)} D=${d.toFixed(3)}`;await enqueueSerialWrite(new TextEncoder().encode(`${command}\n`),command);};
  const displayedLog=(line:LogLine)=>displayFormat==='hex'&&line.direction!=='SYS'?(line.rawHex??bytesToHex(new TextEncoder().encode(line.text))):line.text;
  const visibleLogs = displayFormat === 'hex' ? logs : logs.filter((line) => line.text.length > 0);
  const fragment = displayFormat === 'hex' ? liveFragmentHex : liveFragment;
  const copyTerminal=async()=>{const content=[...visibleLogs.map((line)=>`${line.time} ${line.direction} ${displayedLog(line)}`),fragment?`RX ${fragment}`:''].filter(Boolean).join('\n');try{await navigator.clipboard.writeText(content);setCopied(true);window.setTimeout(()=>setCopied(false),1500);}catch{setError('Could not copy terminal output.');}};
  const latest=liveValues;
  const values=useMemo(()=>plots.map((plot)=>Number.isFinite(latest[plot.field])?latest[plot.field].toFixed(2):'—'),[latest,plots]);
  const addPlot=()=>setPlots((current)=>{const id=nextPlotId.current++;const nextUnusedField=detectedFields.findIndex((_,field)=>!current.some((plot)=>plot.field===field));return[...current,{id,name:`Plot ${id}`,color:PLOT_COLORS[(id-1)%PLOT_COLORS.length],field:nextUnusedField>=0?nextUnusedField:0}];});
  const addAllFields=()=>setPlots((current)=>{const used=new Set(current.map((plot)=>plot.field));return[...current,...detectedFields.flatMap((_,field)=>{if(used.has(field))return[];const id=nextPlotId.current++;return[{id,name:`Plot ${id}`,color:PLOT_COLORS[(id-1)%PLOT_COLORS.length],field}];})];});
  const addWorkspaceItem=(type:ComponentType)=>{if(workspaceItems.length>=3){setError(language==='zh'?'遥测控制台最多支持 3 个组件。':'The telemetry console supports up to three components.');return;}setWorkspaceItems((current)=>[...current,{id:nextWorkspaceId.current++,type}]);};
  const beginComponentDrag=(event:import('react').DragEvent<HTMLButtonElement>,type:ComponentType)=>{event.dataTransfer.effectAllowed='copy';event.dataTransfer.setData('application/x-web-serial-component',type);};
  const dropComponent=(event:import('react').DragEvent<HTMLElement>)=>{event.preventDefault();if(workspaceItems.length>=3){setError(language==='zh'?'遥测控制台最多支持 3 个组件。':'The telemetry console supports up to three components.');return;}const type=event.dataTransfer.getData('application/x-web-serial-component') as ComponentType;if(!COMPONENT_TYPES.includes(type))return;addWorkspaceItem(type);};
  const clearTerminal=()=>{terminalGenerationRef.current+=1;pendingLogsRef.current=[];framerRef.current.clear();partialLine.current='';lastFragment.current='';lastFragmentHex.current='';setDroppedLogs(0);setLiveFragment('');setLiveFragmentHex('');setLogs([]);};
  const zh=language==='zh';
  const statusText=disconnecting?(zh?'正在断开':'Disconnecting'):connecting?(zh?'正在连接':'Connecting'):connected?(zh?'已连接':'Connected'):demo?(zh?'演示数据':'Demo stream'):(zh?'未连接':'Disconnected');

  const terminalPanel=<Tabs defaultValue="terminal" className="sm-terminal sm-card">
    <div className="sm-terminal-head"><TabsList><TabsTrigger value="terminal">{zh?'终端':'Terminal'}</TabsTrigger><TabsTrigger value="format">{zh?'数据格式':'Data format'}</TabsTrigger></TabsList><div className="sm-terminal-actions"><span className={connected||demo?'streaming':''}><i/>{terminalPaused?(zh?'输出已暂停':'Output paused'):connected||demo?(zh?'RX 实时':'RX live'):(zh?'RX 空闲':'RX idle')}</span><span><ArrowDownToLine size={14}/>{bytesReceived.toLocaleString()} {zh?'字节':'bytes'}</span><select className="sm-terminal-select" value={receiveEncoding} onChange={(event)=>setReceiveEncoding(event.target.value as 'utf-8'|'gbk')} aria-label={zh?'接收编码':'Receive encoding'}><option value="utf-8">UTF-8</option><option value="gbk">GBK / GB2312</option></select><select className="sm-terminal-select" value={displayFormat} onChange={(event)=>setDisplayFormat(event.target.value as 'text'|'hex')} aria-label={zh?'显示格式':'Display format'}><option value="text">{zh?'文本':'Text'}</option><option value="hex">HEX</option></select><Button variant="ghost" size="sm" onClick={copyTerminal}><Copy size={14}/>{copied?(zh?'已复制':'Copied'):(zh?'复制':'Copy')}</Button><Button variant="ghost" size="sm" onClick={()=>setTerminalPaused((value)=>!value)}>{terminalPaused?<Play size={14}/>:<Pause size={14}/>} {terminalPaused?(zh?'继续':'Resume'):(zh?'暂停':'Pause')}</Button><Button variant="ghost" size="sm" onClick={clearTerminal}><Eraser size={14}/>{zh?'清空':'Clear'}</Button></div></div>
    <TabsContent value="terminal" className="sm-terminal-content"><div className="sm-output" ref={terminalRef} aria-live="polite" onScroll={(event)=>{const element=event.currentTarget;setAutoScroll(element.scrollHeight-element.scrollTop-element.clientHeight<28);}}>{visibleLogs.map((line)=><div className="sm-log" key={line.id}><time>{line.time}</time><b className={line.direction.toLowerCase()}>{line.direction}</b><code>{displayedLog(line)}</code></div>)}{fragment&&<div className="sm-log sm-fragment"><time>{now()}</time><b className="rx">RX</b><code>{displayFormat==='hex'?liveFragmentHex:liveFragment}<span className="sm-caret"/></code></div>}{!visibleLogs.length&&!fragment&&<div className="sm-terminal-empty"><TerminalSquare size={20}/><span>{zh?'等待串口输出':'Waiting for serial output'}</span></div>}</div><div className="sm-terminal-footer"><button className={autoScroll?'active':''} onClick={()=>setAutoScroll((value)=>!value)}>{zh?'自动滚动':'Auto-scroll'} {autoScroll?(zh?'开启':'on'):(zh?'关闭':'off')}</button><span>{visibleLogs.length} {zh?'行已保留':'lines retained'}</span>{droppedLogs>0&&<span>{droppedLogs} {zh?'行因待显示队列已满而丢弃':'lines dropped while waiting to display'}</span>}</div><div className="sm-send"><div className="sm-send-mode" role="group" aria-label={zh?'发送格式':'Send format'}><button type="button" className={sendFormat==='text'?'active':''} aria-pressed={sendFormat==='text'} onClick={()=>setSendFormat('text')}>{zh?'字符串':'String'}</button><button type="button" className={sendFormat==='hex'?'active':''} aria-pressed={sendFormat==='hex'} onClick={()=>setSendFormat('hex')}>HEX</button></div><Input value={message} onChange={(event)=>setMessage(event.target.value)} onKeyDown={(event)=>event.key==='Enter'&&!event.nativeEvent.isComposing&&!disconnecting&&void sendMessage()} placeholder={sendFormat==='hex'?(zh?'输入 HEX 字节，例如 01 0A FF':'Enter HEX bytes, e.g. 01 0A FF'):(zh?'输入命令并按 Enter':'Type a command and press Enter')} aria-label={zh?'串口命令':'Serial command'}/><Button variant="outline" size="icon" className="sm-send-clear" onClick={()=>setMessage('')} disabled={!message} aria-label={zh?'清除发送内容':'Clear send input'}><Eraser size={15}/></Button><Button className="sm-send-submit" disabled={!connected||disconnecting||!message.trim()} onClick={sendMessage}><Send size={16}/>{zh?'发送':'Send'}</Button></div></TabsContent>
    <TabsContent value="format" className="sm-format">
      <div className="sm-format-intro"><div className="sm-component-icon"><Braces size={18}/></div><div><strong>{zh?'当前解析器真实支持的格式':'Formats the current parser actually supports'}</strong><p>{zh?'解析器会逐行尝试文本 JSON、带标签的键值对，最后尝试分隔数值。只提取有限的整数或浮点数。':'Each completed text line is tried as JSON, labeled key/value text, then delimited numbers. Only finite integers and floating-point values are extracted.'}</p></div></div>
      <div className="sm-format-warning"><strong>{zh?'协议范围':'Protocol scope'}</strong><span>{zh?'当前版本仅支持 UTF-8/ASCII 文本帧，包括分隔数值、带名称字段和 JSON。尚未实现任何二进制浮点帧或原始字节流解析。':'This release accepts UTF-8/ASCII text frames: delimited values, named fields, and JSON. Binary floating-point frames and raw byte-stream parsing are not implemented.'}</span></div>
      <div className="sm-format-grid">
        <div className="sm-code-example"><span>{zh?'Arduino：CSV 数值':'Arduino: CSV values'}</span><pre><code>{'Serial.print(ax, 3);\nSerial.print(",");\nSerial.print(ay, 3);\nSerial.print(",");\nSerial.println(az, 3);'}</code></pre><p>{zh?'终端输出示例：':'Serial output:'} <code>-2.077,-5.402,8.956</code></p></div>
        <div className="sm-code-example"><span>{zh?'C/C++：带名称字段':'C/C++: named fields'}</span><pre><code>{'printf("accel.x=%.3f accel.y=%.3f accel.z=%.3f\\r\\n",\n       ax, ay, az);'}</code></pre><p>{zh?'生成可直接绑定的':'Creates directly bindable'} <code>accel.x</code>、<code>accel.y</code>、<code>accel.z</code>.</p></div>
        <div className="sm-code-example"><span>{zh?'Arduino：欧拉角':'Arduino: Euler angles'}</span><pre><code>{'Serial.print("euler.roll="); Serial.print(roll, 2);\nSerial.print(" euler.pitch="); Serial.print(pitch, 2);\nSerial.print(" euler.yaw="); Serial.println(yaw, 2);'}</code></pre><p>{zh?'可分别绑定到 3D IMU 的横滚、俯仰和偏航。':'Bind the three fields to Roll, Pitch, and Yaw in the 3D IMU.'}</p></div>
        <div className="sm-code-example"><span>{zh?'JSON 文本帧':'JSON text frame'}</span><pre><code>{'Serial.printf("{\\\"temp\\\":%.2f,\\\"voltage\\\":%.3f}\\n",\n              temperature, voltage);'}</code></pre><p>{zh?'JSON 可以嵌套；例如':'JSON may be nested; for example'} <code>power.voltage</code> {zh?'会成为字段名。':'becomes a field name.'}</p></div>
        <div className="sm-code-example"><span>{zh?'PID 参数命令':'PID parameter command'}</span><pre><code>{'PID P=0.800 I=0.150 D=0.040\\n\n// Firmware example:\nsscanf(line, "PID P=%f I=%f D=%f", &kp, &ki, &kd);'}</code></pre><p>{zh?'PID 组件仅在点击“发送参数”时发送一行文本，避免拖动滑块时高频占用串口。':'The PID widget sends one text line only when Send PID is clicked, avoiding serial traffic on every slider movement.'}</p></div>
      </div>
      <div className="sm-format-note"><strong>{zh?'分帧规则':'Framing rule'}</strong><span>{zh?'每个样本必须以 LF、CR 或 CRLF 结尾。没有换行的数据会先作为终端实时片段显示，收到行尾后才会参与绘图解析。':'Every sample must end with LF, CR, or CRLF. Data without a line ending remains a live Terminal fragment and is parsed for plotting only after its line ending arrives.'}</span></div>
    </TabsContent>
  </Tabs>;

  return <main className={`sm-shell ${darkMode?'dark':''}`}>
    <header className="sm-topbar"><div className="sm-brand"><div className="sm-brand-mark"><Radio size={19}/></div><div><h1>Web Serial Monitor</h1><p>{zh?'设备数据工作台':'Device data workspace'}</p></div></div><div className="sm-connection-strip"><label className="sm-baud"><span>{zh?'波特率':'Baud'}</span><select value={baudRate} onChange={(event)=>setBaudRate(Number(event.target.value))} disabled={connected||connecting}>{[9600,19200,38400,57600,115200,230400,460800,921600].map((rate)=><option key={rate}>{rate}</option>)}</select></label><div className={`sm-status ${connected||demo||connecting?'online':''}`}><span/>{statusText}</div><div className="sm-language-switch" role="group" aria-label={zh?'界面语言':'Interface language'}><button type="button" className={zh?'active':''} aria-pressed={zh} onClick={()=>setLanguage('zh')}>中文</button><button type="button" className={!zh?'active':''} aria-pressed={!zh} onClick={()=>setLanguage('en')}>EN</button></div><Button variant="outline" size="icon" className="sm-theme-toggle" onClick={()=>setDarkMode((current)=>!current)} aria-label={darkMode?(zh?'使用浅色主题':'Use light theme'):(zh?'使用深色主题':'Use dark theme')}>{darkMode?<Sun size={16}/>:<Moon size={16}/>}</Button><a className="sm-github-link" href="https://github.com/lewuq/Web-Serial-Monitor" target="_blank" rel="noopener noreferrer" aria-label={zh?'在 GitHub 查看仓库':'View repository on GitHub'} title={zh?'在 GitHub 查看仓库':'View repository on GitHub'}><svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.23.48-2.7-1.07-2.7-1.07-.36-.92-.88-1.16-.88-1.16-.72-.49.05-.48.05-.48.8.06 1.22.82 1.22.82.71 1.21 1.87.86 2.33.66.07-.51.28-.86.51-1.06-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.65 7.65 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.03 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.28.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.19 0 .21.15.45.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg></a><Button className="sm-connect" disabled={connecting||disconnecting} onClick={connected?disconnect:connect}>{connected?<Unplug size={16}/>:<Usb size={16}/>} {connected?(zh?'断开连接':'Disconnect'):connecting?(zh?'正在连接':'Connecting…'):(zh?'连接设备':'Connect device')}</Button></div></header>
    <nav className="sm-mobile-component-strip" aria-label={zh?'组件库':'Components'}>{COMPONENT_TYPES.map((type)=><button key={type} disabled={workspaceItems.length>=3} onClick={()=>addWorkspaceItem(type)}><ComponentGlyph type={type}/><span>{componentName(type,zh)}</span></button>)}</nav>
    <div className="sm-workspace"><aside className="sm-sidebar"><div className="sm-sidebar-section"><p className="sm-eyebrow">{zh?'工作区':'Workspace'}</p><div className="sm-nav active"><LineChart size={18}/><span>{zh?'遥测工作台':'Telemetry Studio'}</span><i className={connected||demo?'live':''}>{connected||demo?(zh?'实时':'Live'):''}</i></div></div>
      <div className="sm-sidebar-section"><div className="sm-section-row"><p className="sm-eyebrow">{zh?'绘图绑定':'Plot bindings'}</p><div className="sm-binding-actions">{detectedFields.length>0&&<Button variant="ghost" size="sm" className="sm-add-plot" onClick={addAllFields}>{zh?'全部添加':'Add all'}</Button>}<Button variant="ghost" size="sm" className="sm-add-plot" onClick={addPlot}><Plus size={14}/>{zh?'添加':'Add'}</Button></div></div><p className="sm-channel-help">{detectedFields.length?(zh?`检测到 ${detectedFields.length} 个数值字段`:`${detectedFields.length} numeric fields detected`):(zh?'连接设备后自动发现字段':'Connect a device to discover fields')}</p>{plots.map((plot,index)=><div className="sm-channel" key={plot.id}><span style={{background:plot.color}}/><label>{zh?`曲线 ${index+1}`:plot.name}</label><select value={plot.field} onChange={(event)=>setPlots((current)=>current.map((item)=>item.id===plot.id?{...item,field:Number(event.target.value)}:item))} disabled={!detectedFields.length}>{detectedFields.length?detectedFields.map((fieldName,field)=><option value={field} key={`${fieldName}-${field}`}>{fieldName}</option>):<option>{zh?'等待数据':'Waiting for data'}</option>}</select><strong>{values[index]}</strong><button className="sm-remove-plot" onClick={()=>setPlots((current)=>current.filter((item)=>item.id!==plot.id))} aria-label={zh?`删除曲线 ${index+1}`:`Remove ${plot.name}`}><Trash2 size={13}/></button></div>)}{!plots.length&&<div className="sm-no-plots">{zh?'尚未添加曲线':'No plots added'}</div>}</div>
      <ComponentPalette zh={zh} atCapacity={workspaceItems.length>=3} onDragStart={beginComponentDrag} onAdd={addWorkspaceItem}/>
      <div className="sm-device"><Plug size={18}/><div><strong>Web Serial</strong><span>{browserSupported?(zh?'当前浏览器可用':'Available in this browser'):(zh?'需要 Chrome 或 Edge':'Chrome or Edge required')}</span></div></div></aside>
      <section className="sm-main">
        <ResizablePanelGroup orientation="vertical" className="sm-workbench-stack"><ResizablePanel id="telemetry-components" defaultSize="64%" minSize="34%"><div className="sm-console-panel-wrap"><TelemetryControlConsole items={workspaceItems} latest={latest} points={points} plots={plots} detectedFields={detectedFields} plotWindow={plotWindow} panOffset={panOffset} verticalPan={verticalPan} plotPaused={plotPaused} resetKey={plotResetKey} zh={zh} connected={connected&&!disconnecting} toolbarActions={<div className="sm-actions sm-console-actions"><Button variant="outline" size="sm" className={demo?'sm-demo-stop':'sm-demo-start'} onClick={toggleDemo} disabled={connected||connecting}>{demo?<CircleStop size={14}/>:<Play size={14}/>} {demo?(zh?'停止演示':'Stop demo'):(zh?'运行演示':'Run demo')}</Button></div>} onDrop={dropComponent} onRemove={(id)=>setWorkspaceItems((current)=>current.filter((item)=>item.id!==id))} onSendPid={sendPid} onSendCommand={sendCommand} onPanOffset={setPanOffset} onVerticalPan={setVerticalPan} onTogglePlotPaused={()=>setPlotPaused((value)=>!value)} onResetView={resetPlotView} onClearPlot={()=>{clearPlotData();setPanOffset(0);}}/></div></ResizablePanel><ResizableHandle withHandle className="sm-stack-resize-handle" aria-label={zh?'上下拖动调整控制台和终端高度':'Drag vertically to resize the console and terminal'}/><ResizablePanel id="telemetry-terminal" defaultSize="36%" minSize="22%"><div className="sm-terminal-panel-wrap">{terminalPanel}</div></ResizablePanel></ResizablePanelGroup>
        {error&&<div className="sm-error" role="alert">{error}<button onClick={()=>setError('')}>{zh?'关闭':'Dismiss'}</button></div>}</section>
    </div>
  </main>;
}
