export type UserRole = 'admin' | 'manager' | 'operator' | 'viewer';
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
  | 'users.delete';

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
  createdAt: string;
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
};

export type CreateAssetInput = {
  name: string;
  type: string;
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
  severity: 'low' | 'medium' | 'high';
  title: string;
  message: string;
  createdAt: string;
};

export type AuditAction = 'create' | 'update' | 'delete';

export type AuditEntity = 'company' | 'user' | 'device' | 'driver' | 'asset';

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

export type NotificationEventType = 'geofence_enter' | 'geofence_exit' | 'ignition_on' | 'ignition_off' | 'overspeed';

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
