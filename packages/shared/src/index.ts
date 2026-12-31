export type UserRole = 'super_user' | 'admin' | 'manager' | 'operator' | 'viewer';
export type UserStatus = 'active' | 'inactive' | 'suspended';
export type CompanyStatus = 'active' | 'inactive';
export type UserPermission =
  | 'companies.view'
  | 'companies.create'
  | 'companies.edit'
  | 'companies.delete'
  | 'devices.view'
  | 'devices.create'
  | 'devices.update'
  | 'devices.delete'
  | 'models.view'
  | 'models.create'
  | 'models.update'
  | 'models.delete'
  | 'drivers.view'
  | 'drivers.create'
  | 'drivers.update'
  | 'drivers.delete'
  | 'assets.view'
  | 'assets.create'
  | 'assets.update'
  | 'assets.delete'
  | 'alerts.view'
  | 'events.view'
  | 'users.view'
  | 'users.create'
  | 'users.update'
  | 'users.delete'
  /** See online users, sign-in history, server health and connection problems. */
  | 'system.view'
  /** Sign users out and set other users' passwords. */
  | 'system.manage'
  /** B2C service desk: consumers, their plans and support tickets. */
  | 'servicedesk.view'
  | 'servicedesk.create'
  | 'servicedesk.update'
  | 'servicedesk.delete';

export type Company = {
  id: string;
  name: string;
  parentCompanyId: string | null;
  status: CompanyStatus;
  createdAt: string;
};

export type CreateCompanyInput = {
  name: string;
  parentCompanyId?: string;
};

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  tenantId: string;
  status: UserStatus;
  createdAt: string;
  permissions: UserPermission[];
  explicitPermissions?: UserPermission[];
};

export type User = AuthUser & {
  phone?: string;
  lastLogin?: string;
  /** Who made this user a Super User; that user (and theirs, upwards) may change or delete it. */
  superUserBy?: string;
  /** Whether the signed-in user may change or delete this user (false for a Super User above them). */
  canManage?: boolean;
};

export type CreateUserInput = {
  name: string;
  email: string;
  password: string;
  role: UserRole;
  phone?: string;
  tenantId?: string;
  permissions?: UserPermission[];
};

export type DeviceParameters = {
  batteryVoltage: number;
  batteryCurrent: number;
  batteryPercentage: number;
  temperature: number;
  imei: string;
  imsi: string;
  iccid: string;
  signalStrength: number;
  gpsSatellites: number;
  firmwareVersion: string;
};

export type SpeedUnit = 'km/h' | 'mi/h';

/**
 * The user's choice between kilometres and miles, kept per device (or per asset that has no device).
 * Stored values are always SI (metres, metres per second); this only decides how they are shown.
 */
export type UnitSystem = 'metric' | 'imperial';

export type IgnitionStatus = 'on' | 'off';

export type MovementStatus = 'moving' | 'idling' | 'stationary';

export type DeviceSettings = {
  /** Legacy: derived from unitSystem (metric = km/h, imperial = mi/h). */
  speedUnit: SpeedUnit;
  unitSystem?: UnitSystem;
  /**
   * How trips are found: 'system' (default) from movement, ignition and stops; 'device' from the
   * tracker's own journey start/stop reports (Astra Protocol X trackers).
   */
  tripMode?: TripMode;
};

export type TripMode = 'system' | 'device';

/** The tracker's network link to the ingestion server. */
export type DeviceConnection = {
  /** null: the server does not record links yet. */
  connected: boolean | null;
  /** When the current (or last) link was made, ISO time. */
  connectedAt: string | null;
  /** When the last link ended, or was last heard if it died silently; null while connected. */
  endedAt: string | null;
};

export type FleetDevice = {
  id: string;
  name: string;
  tenantId: string;
  status: 'online' | 'offline' | 'maintenance';
  location: string;
  lastSeen: string;
  battery: number;
  lastCommunication?: string;
  lastGps?: string;
  lastReport?: string;
  batteryLevel?: number;
  externalVoltage?: number;
  signalStrength?: number;
  gpsSignalStrength?: number;
  temperature: number;
  /** Always km/h as reported by the tracker; convert with unitSystem to show it. */
  speed: number;
  /** Label of the unit the user chose to see speeds in (matches unitSystem). */
  speedUnit?: SpeedUnit;
  unitSystem?: UnitSystem;
  ignitionStatus?: IgnitionStatus;
  movementStatus?: MovementStatus;
  settings?: DeviceSettings;
  parameters?: DeviceParameters;
  driverId?: string;
  assetId?: string;
  /** Read-only: name of the asset this device is linked to. */
  assetName?: string;
  /** Vehicle VIN as the tracker last read it over OBD or FMS; absent when it never did. */
  vin?: string;
  /** When that VIN was last reported (ISO time). */
  vinReportedAt?: string;
  createdAt: string;
};

/** A kind of tracker the server knows. Trackers match by the model they report or by the start of their IMEI. */
export type DeviceModel = {
  id: string;
  /** Company that added it. The parent company's models are visible to everyone. */
  tenantId: string;
  name: string;
  manufacturer: string;
  notes: string;
  active: boolean;
  /** Model names as trackers report them when they connect, e.g. AT240. */
  codes: string[];
  /** Starts of IMEIs, usually the first 8 digits, which name the hardware model. */
  imeiPrefixes: string[];
  /** Path of the picture, or null. */
  imageUrl: string | null;
  createdAt: string;
  updatedAt: string;
};

export type DeviceModelInput = Pick<DeviceModel, 'name' | 'manufacturer' | 'notes' | 'active' | 'codes' | 'imeiPrefixes'>;

/** A tracker the server turned away because no active model matches it. */
export type RefusedDevice = { imei: string; model: string | null; protocol: string; ipAddress: string | null; firstAt: string; lastAt: string; attempts: number };

export type DeviceModelsPage = {
  models: Array<DeviceModel & { deviceCount: number; canEdit: boolean }>;
  /** On: the tracker server accepts only trackers that match an active model. */
  enforce: boolean;
  /** Whether the signed-in user may switch that (parent company only). */
  canEnforce: boolean;
  /** False until the tracker server supports device models and has the current list. */
  trackerReady: boolean;
  /** Known devices that no active model matches. */
  unmatched: Array<{ id: string; name: string; imei: string; model: string | null }>;
  refused: RefusedDevice[];
};

export type CreateDeviceInput = {
  name: string;
  imei: string;
  type: 'vehicle' | 'trailer' | 'asset';
  tenantId?: string;
  settings?: DeviceSettings;
};

export type Driver = {
  id: string;
  name: string;
  email: string;
  phone: string;
  licenseNumber: string;
  status: 'active' | 'inactive' | 'suspended';
  assignedDevices: string[];
  createdAt: string;
  tenantId: string;
};

export type CreateDriverInput = {
  name: string;
  email: string;
  phone: string;
  licenseNumber: string;
  tenantId?: string;
};

export type Asset = {
  id: string;
  name: string;
  type: string;
  status: 'active' | 'inactive' | 'maintenance';
  deviceId?: string;
  /** The driver assigned to this asset, if any. */
  driverId?: string;
  /** Read-only: the linked device with its live data, filled in when assets are listed. */
  device?: FleetDevice | null;
  location: string;
  value?: number;
  createdAt: string;
  tenantId: string;
  /** Unit choice. With a linked device it is the device's (one setting, shown on both pages). */
  unitSystem?: UnitSystem;
  /** Vehicles only: distance driven in metres, set by a user and increased while the vehicle moves. */
  odometerM?: number;
  /** Speed limit in metres per second; going over it can notify (see overspeed). */
  speedLimitMps?: number;
  alertRules?: AssetAlertRules;
  /** Vehicles only: the number plate. */
  registrationNumber?: string;
  /** Vehicles only: the VIN typed in by a user. A VIN the tracker reads (device.vin) goes before it. */
  vin?: string;
};

export type CreateAssetInput = {
  name: string;
  type: string;
  registrationNumber?: string;
  vin?: string;
  value?: number;
  tenantId?: string;
};

export type FleetOverview = {
  totalVehicles: number;
  onlineVehicles: number;
  activeAlerts: number;
  averageFuelEfficiency: number;
  lastUpdated: string;
};

export type DeviceTelemetryEvent = {
  deviceId: string;
  timestamp: string;
  speed: number;
  temperature: number;
  battery: number;
  ignitionStatus?: IgnitionStatus;
  latitude?: number;
  longitude?: number;
  heading?: number;
  locationLabel?: string;
  address?: string;
  alert?: string;
};

export type DeviceJourneyEvent = {
  id: string;
  deviceId: string;
  tenantId: string;
  timestamp: string;
  speed: number;
  temperature: number;
  battery: number;
  ignitionStatus?: IgnitionStatus;
  latitude: number;
  longitude: number;
  heading?: number;
  locationLabel?: string;
  address?: string;
  alert?: string;
};

export type FleetAlert = {
  id: string;
  deviceId: string;
  /** Set for alerts raised from tracker reports (see AlertType). */
  type?: string;
  assetId?: string;
  assetName?: string;
  lat?: number;
  lng?: number;
  severity: 'low' | 'medium' | 'high';
  title: string;
  message: string;
  createdAt: string;
};

export type AuditAction = 'create' | 'update' | 'delete';

export type AuditEntity = 'company' | 'user' | 'device' | 'model' | 'driver' | 'asset' | 'geofence' | 'settings' | 'maintenance' | 'plan' | 'command' | 'consumer' | 'consumer_plan' | 'ticket';

export type FleetEvent = {
  id: string;
  action: AuditAction;
  entity: AuditEntity;
  entityId: string;
  tenantId: string;
  createdAt: string;
  actor: {
    id: string;
    name: string;
    email: string;
    role: UserRole;
  };
  summary: string;
};

export type GeofenceScope = 'user' | 'app';

export type GeofenceShape =
  | { type: 'circle'; center: { lat: number; lng: number }; radiusM: number }
  | { type: 'polygon'; points: Array<{ lat: number; lng: number }> };

/**
 * A watched area. 'user' geofences belong to one person and only notify them; 'app' geofences are set
 * by a manager for the whole company and notify everyone who can see the device.
 */
export type Geofence = {
  id: string;
  name: string;
  scope: GeofenceScope;
  /** Company the geofence belongs to (app-wide geofences cover this company and the ones below it). */
  tenantId: string;
  ownerUserId: string;
  ownerName?: string;
  shape: GeofenceShape;
  /** Devices it watches; empty means every device the geofence's audience can see. */
  deviceIds: string[];
  notifyOnEnter: boolean;
  notifyOnExit: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
};

export type GeofenceInput = {
  name: string;
  scope?: GeofenceScope;
  tenantId?: string;
  shape: GeofenceShape;
  deviceIds?: string[];
  notifyOnEnter?: boolean;
  notifyOnExit?: boolean;
  active?: boolean;
};

/** Alarms a device raises (or that are worked out from its reports); each asset chooses which ones it raises. */
export type AlertType = 'low_battery' | 'power_disconnected' | 'tampering' | 'towing' | 'panic' | 'collision' | 'harsh_driving' | 'parked_motion';

export type NotificationEventType =
  | 'geofence_enter'
  | 'geofence_exit'
  | 'ignition_on'
  | 'ignition_off'
  | 'overspeed'
  | AlertType
  | 'maintenance_due'
  | 'plan_expiring';

/** Which alerts an asset raises, set on the asset page. Types left out use their default. */
export type AssetAlertRules = {
  enabled: Partial<Record<AlertType, boolean>>;
  /** Percent; the device battery crossing below it raises low_battery (default 20). */
  lowBatteryPercent?: number;
};

/** What a user is notified about for one asset (geofence events are on until switched off). */
export type AssetNotificationSettings = {
  assetId: string;
  events: Record<NotificationEventType, boolean>;
};

export type FleetNotification = {
  id: string;
  type: NotificationEventType;
  title: string;
  message: string;
  deviceId: string;
  deviceName?: string;
  assetId?: string;
  assetName?: string;
  geofenceId?: string;
  geofenceName?: string;
  lat?: number;
  lng?: number;
  createdAt: string;
  readAt: string | null;
};

export type MaintenanceKind = 'service' | 'oil_change' | 'tyres' | 'brakes' | 'battery' | 'inspection' | 'insurance' | 'registration' | 'other';

/** unscheduled: no due date or distance set; due_soon: within 14 days or 1,000 km; overdue: past either. */
export type MaintenanceStatus = 'ok' | 'due_soon' | 'overdue' | 'unscheduled';

export type MaintenanceLogEntry = {
  /** YYYY-MM-DD */
  date: string;
  odometerM?: number;
  cost?: number;
  notes?: string;
};

/**
 * One thing to keep up with on an asset (a service, an oil change, an inspection…). Dates are YYYY-MM-DD;
 * distances are metres (shown in km or miles by the asset's unit choice).
 */
export type MaintenanceRecord = {
  id: string;
  assetId: string;
  tenantId: string;
  kind: MaintenanceKind;
  name: string;
  lastDate?: string;
  lastOdometerM?: number;
  /** Repeat every N days / metres: "mark done" works out the next due from these. */
  intervalDays?: number;
  intervalM?: number;
  nextDueDate?: string;
  nextDueOdometerM?: number;
  notes?: string;
  history: MaintenanceLogEntry[];
  createdAt: string;
  updatedAt: string;
  /** Read-only, worked out when listed. */
  status?: MaintenanceStatus;
  daysLeft?: number;
  metersLeft?: number;
};

export type MaintenanceInput = {
  kind?: MaintenanceKind;
  name?: string;
  lastDate?: string | null;
  lastOdometerM?: number | null;
  intervalDays?: number | null;
  intervalM?: number | null;
  nextDueDate?: string | null;
  nextDueOdometerM?: number | null;
  notes?: string;
};

export type PlanStatus = 'no_plan' | 'active' | 'expiring' | 'expired';

/** A plan HQ offers: how long it adds and what it costs. */
export type PlanCatalogItem = {
  id: string;
  name: string;
  months: number;
  price: number;
  currency: string;
  description?: string;
  active: boolean;
};

/** A device's platform validity. Dates are YYYY-MM-DD; the device is valid up to and including expiresAt. */
export type DevicePlan = {
  deviceId: string;
  tenantId: string;
  planName: string;
  startedAt: string;
  expiresAt: string;
  updatedAt: string;
};

export type DevicePlanSummary = {
  deviceId: string;
  deviceName: string;
  imei?: string;
  tenantId: string;
  assetName?: string;
  plan: DevicePlan | null;
  status: PlanStatus;
  /** Days until expiry (negative once expired). */
  daysLeft?: number;
};

export type PlanOrderStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

/** A request to add validity to a device. HQ approves it (recording how it was paid) and the expiry moves. */
export type PlanOrder = {
  id: string;
  deviceId: string;
  deviceName: string;
  tenantId: string;
  planId: string;
  planName: string;
  months: number;
  price: number;
  currency: string;
  status: PlanOrderStatus;
  requestedBy: { id: string; name: string };
  requestedAt: string;
  decidedBy?: { id: string; name: string };
  decidedAt?: string;
  paymentRef?: string;
  note?: string;
  /** The expiry the device got when the order was approved. */
  newExpiresAt?: string;
};

/** Trip and alert totals for one device or asset over a period. Distances in metres, speeds in km/h, times in seconds. */
export type InsightTotals = {
  trips: number;
  distanceM: number;
  drivingSeconds: number;
  idleSeconds: number;
  maxSpeedKph: number;
  alerts: number;
};

export type DeviceInsightRow = InsightTotals & {
  deviceId: string;
  name: string;
  imei?: string;
  companyId: string;
  companyName: string;
  assetName?: string;
  status: string;
  lastSeen?: string;
  batteryPercent?: number;
  avgSpeedKph: number;
  planName?: string;
  planExpiresAt?: string;
  planStatus: PlanStatus;
  planDaysLeft?: number;
};

export type AssetInsightRow = InsightTotals & {
  assetId: string;
  name: string;
  type: string;
  status: string;
  companyId: string;
  companyName: string;
  deviceName?: string;
  driverName?: string;
  /** Vehicles only. */
  odometerM?: number;
  maintenanceOverdue: number;
  maintenanceDueSoon: number;
  /** Earliest thing coming due, e.g. "Oil change · 2026-12-20". */
  nextMaintenance?: string;
  unitSystem: UnitSystem;
};

export type CompanyInsightRow = {
  companyId: string;
  companyName: string;
  devices: number;
  online: number;
  assets: number;
  trips: number;
  distanceM: number;
  alerts: number;
};

export type InsightReport = {
  generatedAt: string;
  from: string;
  to: string;
  companyId: string;
  companyName: string;
  /** Trips are only kept from this time (older ones were never synced); the period may start before it. */
  tripDataFrom?: string;
  company: {
    devices: number;
    online: number;
    offline: number;
    assets: number;
    vehicles: number;
    trips: number;
    distanceM: number;
    drivingSeconds: number;
    idleSeconds: number;
    alerts: number;
    alertsByType: Record<string, number>;
    maintenanceOverdue: number;
    maintenanceDueSoon: number;
    plansExpiring: number;
    plansExpired: number;
    devicesWithoutPlan: number;
    byCompany: CompanyInsightRow[];
  };
  devices: DeviceInsightRow[];
  assets: AssetInsightRow[];
};

export type CommHealth = 'good' | 'fair' | 'poor' | 'silent';

/**
 * How well a device communicated over a period. Times are seconds. Signal is the tracker's GSM signal value
 * (0 to 31, higher is better; dBm = -113 + 2 x value). First fix is estimated: after a silence of more than
 * 10 minutes, how long until the next report with a GPS fix.
 */
export type CommunicationStats = {
  reports: number;
  reportsPerDay: number;
  gpsFixPercent: number;
  /** Share of reports the tracker had stored and sent later (these are left out of latency). */
  storedPercent: number;
  avgLatencySeconds?: number;
  maxLatencySeconds?: number;
  avgSignal?: number;
  minSignal?: number;
  poorSignalPercent?: number;
  avgSatellites?: number;
  minSatellites?: number;
  /** Share of reports with fewer than 4 satellites in use. */
  lowSatellitePercent?: number;
  /** Wake-ups measured: from the device's own report when it sends one, else worked out from the reports. */
  firstFixStarts: number;
  firstFixSource?: 'device' | 'estimated';
  /** Satellites in view, HDOP, position error and fix availability, from the protocol's GNSS module when the device sends it. */
  avgSatellitesInView?: number;
  minSatellitesInView?: number;
  avgHdop?: number;
  avgPositionErrorM?: number;
  avgFixAvailabilityPercent?: number;
  firstFixAvgSeconds?: number;
  firstFixMaxSeconds?: number;
  firstFixSuccessPercent?: number;
  longestGapSeconds?: number;
  /** Silences longer than 30 minutes, and their total length. */
  gaps: number;
  silentSeconds: number;
  roamingPercent: number;
  jammingReports: number;
  reboots: number;
  minBatteryPercent?: number;
  health: CommHealth;
};

export type CommunicationDeviceRow = CommunicationStats & {
  deviceId: string;
  name: string;
  imei?: string;
  companyId: string;
  companyName: string;
  assetName?: string;
  status: string;
  lastSeen?: string;
};

export type CommunicationAssetRow = CommunicationStats & {
  assetId: string;
  name: string;
  type: string;
  companyId: string;
  companyName: string;
  deviceName?: string;
};

export type CommunicationReport = {
  generatedAt: string;
  from: string;
  to: string;
  companyId: string;
  companyName: string;
  /** False when the database could not answer the time-window queries (older MySQL): gaps and first fix are then missing. */
  windowQueries: boolean;
  /** Where first-fix numbers came from across the devices. */
  firstFixSource: 'device' | 'estimated' | 'mixed' | 'none';
  company: {
    devices: number;
    reporting: number;
    silent: number;
    reports: number;
    gpsFixPercent: number;
    avgLatencySeconds?: number;
    avgSignal?: number;
    avgSatellites?: number;
    firstFixAvgSeconds?: number;
    longestGapSeconds?: number;
    good: number;
    fair: number;
    poor: number;
    byCompany: Array<{ companyId: string; companyName: string; devices: number; silent: number; reports: number; gpsFixPercent: number; avgLatencySeconds?: number; avgSignal?: number; poor: number }>;
  };
  devices: CommunicationDeviceRow[];
  assets: CommunicationAssetRow[];
};

/** A signed-in session, for the System page. `id` is a fingerprint, never the session token. */
export type SystemSession = {
  id: string;
  user: { id: string; name: string; email: string; role: UserRole; tenantId: string };
  online: boolean;
  /** When this unbroken stretch of activity began; null when nothing was heard since the server started. */
  onlineSince: string | null;
  lastSeenAt: string | null;
  signedInAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  /** The session making this request. */
  current: boolean;
  canSignOut: boolean;
};

export type SignInRecord = {
  id: number;
  email: string;
  userId: string | null;
  tenantId: string | null;
  ok: boolean;
  /** Why it failed. */
  reason: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
  endedAt: string | null;
  endReason: 'signed_out' | 'forced' | 'password_changed' | 'account_changed' | null;
};

export type ServerLoad = {
  startedAt: string;
  uptimeSeconds: number;
  /** Average number of busy processors over the last 1, 5 and 15 minutes. */
  loadAverage: [number, number, number];
  cpuCount: number;
  memoryTotalMb: number;
  memoryFreeMb: number;
  processMemoryMb: number;
  /** 99th percentile delay before the server gets to new work, ms. */
  eventLoopDelayMs: number;
  /** Processor use of the whole machine, 0-100; null until measured. */
  cpuPercent: number | null;
  /** Processor use of this service, 100 = one full core. */
  processCpuPercent: number | null;
  /** Averages; units are the trackers or users connected. */
  lastHour: { minutes: number; processCpuPercent: number; units: number };
  /** Most connections and files the service may have open; null when unknown. */
  openFileLimit: number | null;
};

/** An estimate of how many more trackers or users a server can take. */
export type ServerCapacity = {
  kind: 'trackers' | 'users';
  now: number;
  /** null: cannot be estimated, see reason. */
  more: number | null;
  /** The real number is higher, but too few are connected to say how much. */
  atLeast: boolean;
  /** What runs out first. */
  limitedBy: 'processor' | 'memory' | 'connections' | null;
  reason: 'measuring' | 'nobody' | null;
};

export type SystemHealth = {
  api: ServerLoad & {
    capacity: ServerCapacity;
    /** Oldest first, one entry per minute with traffic, at most the last hour. */
    minutes: Array<{ at: string; requests: number; errors: number; dropped: number; averageMs: number; slowestMs: number }>;
    recentErrors: Array<{ at: string; method: string; path: string; status: number }>;
  };
  database: { ok: boolean; responseMs: number };
  /** null: the ingestion server has not reported yet. */
  ingestion: (ServerLoad & { capacity: ServerCapacity; online: boolean; updatedAt: string; openConnections: number; linkedTrackers: number; messagesPerMinute: number; unreadableMessages: number }) | null;
};

/** Sizes in bytes. MySQL refreshes them about once a day and estimates row counts. */
export type DatabaseTable = { database: string; name: string; rows: number; dataBytes: number; indexBytes: number; totalBytes: number; createdAt: string | null };

export type SystemDatabase = {
  version: string | null;
  uptimeSeconds: number | null;
  connections: { open: number; active: number; mostUsed: number; limit: number } | null;
  slowQueries: number | null;
  totalBytes: number;
  dataBytes: number;
  indexBytes: number;
  /** One per database used: the app's own and the trackers' (often the same one). */
  databases: Array<{ name: string; tables: number; totalBytes: number }>;
  /** Largest first. */
  tables: DatabaseTable[];
  checkedAt: string;
};

/** Who ended a tracker's link. */
export type LinkDropReason = 'server' | 'network' | 'replaced' | 'tracker';

export type SystemConnections = {
  /** false: the ingestion server does not record links yet. */
  available: boolean;
  /** Last 24 hours, for the trackers listed. */
  totals: Record<LinkDropReason, number>;
  /** Connections that ended without ever saying which tracker they were. */
  unidentifiedDrops: number;
  trackers: Array<{
    deviceId: string;
    name: string;
    imei: string;
    tenantId: string;
    ipAddress: string | null;
    connection: DeviceConnection;
    drops: Record<LinkDropReason, number>;
    lastDropAt: string | null;
  }>;
};

/** A private (B2C) customer looked after by the service desk. Not a login: they are contacts, not app users. */
export type Consumer = {
  id: string;
  tenantId: string;
  name: string;
  email: string;
  phone: string;
  address: string;
  status: 'active' | 'suspended' | 'closed';
  notes: string;
  /** Trackers this consumer has. A device belongs to one consumer at a time. */
  deviceIds: string[];
  subscription: ConsumerSubscription | null;
  createdAt: string;
  updatedAt: string;
};

export type ConsumerInput = Pick<Consumer, 'name' | 'email' | 'phone' | 'address' | 'status' | 'notes' | 'deviceIds'> & { tenantId?: string };

/** The plan as it was sold, so later changes to the plan don't alter it. Dates are YYYY-MM-DD. */
export type ConsumerSubscription = {
  planId: string;
  planName: string;
  price: number;
  currency: string;
  months: number;
  /** 0: no limit. */
  maxDevices: number;
  startedAt: string;
  expiresAt: string;
  paymentRef?: string;
};

/** A plan sold to consumers (separate from the platform validity of a device). */
export type ConsumerPlan = {
  id: string;
  tenantId: string;
  name: string;
  description: string;
  months: number;
  price: number;
  currency: string;
  /** 0: no limit. */
  maxDevices: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
};

export type ConsumerPlanInput = Pick<ConsumerPlan, 'name' | 'description' | 'months' | 'price' | 'currency' | 'maxDevices' | 'active'> & { tenantId?: string };

export type TicketStatus = 'open' | 'in_progress' | 'waiting' | 'resolved';
export type TicketPriority = 'low' | 'normal' | 'high' | 'urgent';
export type TicketCategory = 'device' | 'billing' | 'app' | 'installation' | 'other';

export type ServiceTicket = {
  id: string;
  tenantId: string;
  consumerId: string;
  subject: string;
  description: string;
  category: TicketCategory;
  priority: TicketPriority;
  status: TicketStatus;
  assignee: { id: string; name: string } | null;
  /** Internal notes, oldest first. Nothing is sent to the consumer. */
  notes: Array<{ at: string; by: string; text: string }>;
  createdBy: { id: string; name: string };
  createdAt: string;
  updatedAt: string;
};

export type ServiceDeskPage = {
  consumers: Array<Consumer & { planStatus: PlanStatus; daysLeft?: number }>;
  /** Also holds the parent company's plans, which every company may sell; canEdit is false for those. */
  plans: Array<ConsumerPlan & { canEdit: boolean }>;
  tickets: Array<ServiceTicket & { consumerName: string }>;
  /** Whether some were left out because there are too many for one answer; a search (`q`) finds those. */
  more: { consumers: boolean; tickets: boolean };
};
