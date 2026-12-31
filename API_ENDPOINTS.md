# EvoSenseFleet - Comprehensive API Endpoints

## Overview
The worker API now provides complete CRUD operations for user, device, driver, and asset management with role-based access control.

## Authentication Endpoints

### Login
- **POST** `/api/auth/login`
- Body: `{ email: string, password: string }`
- Returns: `{ token: string, user: AuthUser }`
- Status: 401 if invalid credentials

### Get Current User
- **GET** `/api/auth/me`
- Headers: `Authorization: Bearer <token>`
- Returns: `AuthUser`
- Status: 401 if unauthorized

### Logout
- **POST** `/api/auth/logout`
- Headers: `Authorization: Bearer <token>`
- Returns: `{ ok: true }`

### Change my password
- **PUT** `/api/auth/password` `{ currentPassword, newPassword }` (at least 8 characters)
- Signs out the user's other sessions.

## User Management Endpoints

### List Users
- **GET** `/api/users`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager
- Returns: `User[]`

### Create User
- **POST** `/api/users`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin
- Body: `CreateUserInput { name, email, password, role, phone? }`
- Returns: `{ id, name, email, role, status, createdAt }` (201)

### Update User
- **PUT** `/api/users/:id`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin
- Body: `Partial<User> { role?, status?, name?, phone? }`
- Returns: `{ id, name, email, role, status }`

### Delete User
- **DELETE** `/api/users/:id`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin
- Returns: `{ ok: true }`

### Set another user's password
- **PUT** `/api/users/:id/password` `{ password }`, needs `system.manage`
- Signs that user out everywhere. Not for your own account, a Super User who is not below you, or a user with permissions you do not have.

### Super Users
- Role `super_user`: every permission, every company.
- Only a Super User can create one or promote a user to one. A Super User can edit, suspend, demote, sign out or delete themselves and the Super Users created below them, never one above or beside them.
- The last active Super User cannot be deleted, demoted or suspended. When a Super User leaves, those they created move to the one above.
- The first one comes from `SUPER_USER_EMAIL` and `SUPER_USER_PASSWORD` in the server's `.env`, read only while no Super User exists.

## System Endpoints

Reading needs `system.view`, signing out needs `system.manage`. Only Super Users have these unless they give them to someone.

- **GET** `/api/system/sessions`: signed-in users with IP address, online since, last active, device
- **POST** `/api/system/sessions/:id/sign-out`: ends that session at once
- **GET** `/api/system/sign-ins?limit&offset`: sign-ins and failed attempts, newest first (kept 1 year)
- **GET** `/api/system/health`: load of the API, database and tracker server, requests per minute, recent errors
- **GET** `/api/system/database`: total size, size and rows of each table, MySQL connections (refreshed once a minute)
- **GET** `/api/system/connections`: tracker links, and what ended them in the last 24 hours

## Device Management Endpoints

### List Devices
- **GET** `/api/devices`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager, operator
- Returns: `FleetDevice[]`

### Get Device Details
- **GET** `/api/devices/:id`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager, operator
- Returns: `DeviceRecord` with full parameters
- Status: 404 if not found

### Create Device
- **POST** `/api/devices`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager
- Body: `CreateDeviceInput { name, imei, type? }`
- Returns: `DeviceRecord` (201)

### Update Device
- **PUT** `/api/devices/:id`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager
- Body: `Partial<DeviceRecord> { name?, status?, location?, parameters? }`
- Returns: `DeviceRecord`

### Delete Device
- **DELETE** `/api/devices/:id`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin
- Returns: `{ ok: true }`

## Driver Management Endpoints

### List Drivers
- **GET** `/api/drivers`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager, operator
- Returns: `Driver[]`

### Create Driver
- **POST** `/api/drivers`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager
- Body: `CreateDriverInput { name, email, phone, licenseNumber }`
- Returns: `Driver` (201)

### Update Driver
- **PUT** `/api/drivers/:id`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager
- Body: `Partial<Driver> { name?, status?, phone?, assignedDevices? }`
- Returns: `Driver`

### Delete Driver
- **DELETE** `/api/drivers/:id`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin
- Returns: `{ ok: true }`

## Asset Management Endpoints

### List Assets
- **GET** `/api/assets`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager
- Returns: `Asset[]`

### Create Asset
- **POST** `/api/assets`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager
- Body: `CreateAssetInput { name, type, value? }`
- Returns: `Asset` (201)

### Update Asset
- **PUT** `/api/assets/:id`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager
- Body: `Partial<Asset> { name?, status?, location?, deviceId?, value? }`
- Returns: `Asset`

### Delete Asset
- **DELETE** `/api/assets/:id`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin
- Returns: `{ ok: true }`

## Fleet Operations Endpoints

### Get Fleet Overview
- **GET** `/api/overview`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager, operator
- Returns: `FleetOverview { totalVehicles, onlineVehicles, activeAlerts, averageFuelEfficiency, lastUpdated }`

### Get Alerts
- **GET** `/api/alerts`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager
- Returns: `FleetAlert[]`

### Submit Telemetry
- **POST** `/api/telemetry`
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager, operator
- Body: `DeviceTelemetryEvent { deviceId, battery, temperature, speed }`
- Returns: `{ ok: true, receivedAt, alert? }`
- Auto-generates alerts if battery ≤ 15% or temperature ≥ 85°C

### Live Telemetry Stream
- **GET** `/api/stream` (EventSource/SSE)
- Headers: `Authorization: Bearer <token>`
- **Required Role**: admin, manager, operator
- Streams real-time device telemetry and alerts
- Keep-alive ping every 15 seconds

## Geofences, Notifications, Odometer and Units

All values are stored in SI (metres, metres per second). A device (or an asset with no device) has one unit
choice, `unitSystem` (`metric` = km, km/h; `imperial` = mi, mph), used only for display. The asset linked to a
device shows and changes the device's choice, so the two pages always agree.

New tables (`fleet_*`) are created on first use in the app's database; if they cannot be created these features
stay off and the rest of the API keeps working.

### Geofences
- **GET** `/api/geofences` - the caller's own geofences plus the app-wide ones they can see
- **POST** `/api/geofences` - `{ name, scope: 'user' | 'app', shape, deviceIds?, notifyOnEnter?, notifyOnExit?, tenantId? }`
  - `shape`: `{ type: 'circle', center: { lat, lng }, radiusM }` (10 m to 500 km) or `{ type: 'polygon', points: [{ lat, lng }, ...] }` (3 to 200 points)
  - `scope: 'user'` is private to the caller; `scope: 'app'` covers a company (and those below it) and needs the **manager** or **admin** role
  - `deviceIds` empty = every device the geofence's audience can see
- **PUT** `/api/geofences/:id` - edit your own, or an app-wide one of your company (manager/admin)
- **DELETE** `/api/geofences/:id`

### Notifications
- **GET** `/api/notifications?limit=50&unread=1` - `{ notifications, unreadCount }` for the caller
- **POST** `/api/notifications/read` - `{ ids: string[] }` or `{ all: true }`
- **GET / PUT** `/api/assets/:id/notification-settings` - the caller's choice of events for this asset: `{ events: { geofence_enter, geofence_exit, ignition_on, ignition_off, overspeed } }` (geofence events default on, the others off)

Events come from a background job (see `DEVICE_PROCESSING_*` in `.env.example`) that reads each tracker's new reports
from the ingestion tables and never writes to them. A device starts from its latest report when first seen, and
events older than an hour update state without notifying.

### Odometer and units
- **PUT** `/api/assets/:id/odometer` - `{ value, unitSystem? }` (vehicle assets only; `value` in km or miles, stored in metres). Driving adds to it automatically.
- **PUT** `/api/assets/:id` also accepts `unitSystem` and `speedLimitMps` (metres per second, or `null` to clear)
- **PUT** `/api/devices/:id/settings` - `{ unitSystem }` (needs `devices.update`)
- Assets returned by `GET /api/assets` carry `unitSystem`, and vehicles carry `odometerM`; devices carry `unitSystem`.

## Devices, Alerts, Maintenance, Plans and Insights

### Creating devices
`POST /api/devices` stores the device in its own table (`fleet_app_devices`), not in `devices` (which is the ingestion
backend's table when both live in one database). The IMEI must be 15 digits and **unique**: an IMEI that is already
registered, as an app device or as a tracker the ingestion backend knows, returns **409**.

### Alerts per asset
Device alarms (low battery, power disconnected, tampering/GPS jamming, towing, panic, collision, harsh driving,
movement while parked) are detected by the background job from the tracker's reason flags and reports.
- **PUT** `/api/assets/:id` accepts `alertRules: { enabled: { towing: true, ... }, lowBatteryPercent? }` (needs `assets.update`). Safety alerts are on by default; harsh driving and parked movement are off.
- Raised alerts appear in `GET /api/alerts` and notify users per their own `notification-settings` (new event types: `low_battery`, `power_disconnected`, `tampering`, `towing`, `panic`, `collision`, `harsh_driving`, `parked_motion`, `maintenance_due`, `plan_expiring`).

### Maintenance (per asset)
- **GET** `/api/assets/:id/maintenance` - `{ odometerM, records }`, each with `status` (`ok`, `due_soon`, `overdue`, `unscheduled`), `daysLeft`, `metersLeft`
- **POST** `/api/assets/:id/maintenance` - `{ kind, name, lastDate?, lastOdometerM?, intervalDays?, intervalM?, nextDueDate?, nextDueOdometerM?, notes? }` (dates `YYYY-MM-DD`, distances in metres)
- **PUT** `/api/assets/:id/maintenance/:rid`, **DELETE** `/api/assets/:id/maintenance/:rid`
- **POST** `/api/assets/:id/maintenance/:rid/done` - `{ date?, odometerM?, cost?, notes? }` logs it and works out the next due from the intervals
- Due soon = within 14 days or 1,000 km. A `maintenance_due` notification is sent once per record and stage.

### Plans and validity
No payment gateway: a purchase is an **order** that HQ (admins/managers of the parent company) approves, recording how it was paid.
- **GET** `/api/plans/devices` - validity per visible device (`no_plan`, `active`, `expiring` within 30 days, `expired`)
- **GET/POST** `/api/plans/catalog`, **PUT/DELETE** `/api/plans/catalog/:id` - the plans on offer (HQ manages)
- **PUT** `/api/devices/:id/plan` - `{ planName, expiresAt, startedAt? }` (HQ sets validity directly)
- **POST** `/api/devices/:id/plan/orders` - `{ planId }` asks for more validity; HQ may add `approve: true, paymentRef` to apply it at once
- **GET** `/api/plans/orders`, **POST** `/api/plans/orders/:id/approve | reject | cancel`
- Approving adds the plan's months to the current expiry (or to today once expired). `plan_expiring` notifications go out 30, 7 and 1 day before and after expiry. Ingestion is not blocked on expiry.

### Insights
- **GET** `/api/insights?from=ISO&to=ISO&companyId=` - totals per device, per asset and for the company (and those below it); the Insights page turns it into Excel, CSV or PDF in the browser. Trip totals come from the synced trips table, so they only go back as far as it has data (`tripDataFrom`).
- **GET** `/api/insights/communication?from=ISO&to=ISO&companyId=` - how well devices communicated (at most 92 days): reports and fix rate, latency, GSM signal (0-31), satellites in use, estimated first fix after a wake-up, silences over 30 minutes, roaming, jamming, reboots, minimum battery, with a good/fair/poor verdict, per device, per asset and per company. Silences need MySQL 8 (`windowQueries: false` otherwise). First fix and satellites in view use the protocol's own GNSS fields when the ingestion database has the optional columns (see `EvoSense-OracleBackend/scripts/add-gnss-columns.sql`), else first fix is estimated.

### Device models
- **GET** `/api/device-models` - models with their number of devices, known devices without a model, refused trackers (`models.view`)
- **POST** `/api/device-models`, **PUT / DELETE** `/api/device-models/:id` - `{ name, manufacturer, notes, active, codes, imeiPrefixes }`. A tracker matches by the model it reports (`codes`) or the start of its IMEI (`imeiPrefixes`, 8 to 15 digits; GT06 trackers report no model).
- **PUT** `/api/device-models/:id/image` - `{ image: <data URL> | null }`, JPEG, PNG or WebP up to 500 KB
- **PUT** `/api/device-models/acceptance` - `{ enforce }`, parent company only. On: the tracker server turns away trackers that match no active model. Changes that would cut off known devices answer `409 would_cut_off` until sent with `?confirm=1`.

### Vehicle identity
- **POST** `/api/assets` and **PUT** `/api/assets/:id` accept `registrationNumber` and `vin` for vehicle types (car, truck, bus ...); an empty value clears them. Other types answer `400`.
- A linked device carries `vin` and `vinReportedAt` when its tracker read the VIN over OBD or FMS (Astra login line, stored by the tracker server in `device_vins`). Show that one before the asset's own `vin`.

### B2C service desk
Needs `servicedesk.view / create / update / delete`. Only Super Users have these until they are given in the permission matrix. Everything is limited to the user's company and those below it.
- **GET** `/api/service-desk?companyId=&q=` - `{ consumers, plans, tickets, more }`; also lists the parent company's active plans, which every company may sell. Holds at most the 500 last changed consumers and 300 tickets (unresolved first); `more.consumers` / `more.tickets` say that some were left out, and `q` (at least part of a name, contact, plan or subject) searches all of them
- **POST** `/api/service-desk/consumers`, **PUT / DELETE** `.../consumers/:id` - `{ name, email, phone, address, status, notes, deviceIds, tenantId? }`. Adding devices also needs `devices.view`. Deleting a consumer deletes their tickets.
- **POST** `/api/service-desk/consumers/:id/subscription` - `{ planId, paymentRef? }`. The same plan adds to the time left; another plan starts today. No payment is taken. **DELETE** ends the plan.
- **POST** `/api/service-desk/plans`, **PUT / DELETE** `.../plans/:id` - `{ name, description, months, price, currency, maxDevices, active, tenantId? }` (`maxDevices` 0: no limit). Separate from the platform validity of a device (`/api/plans`).
- **POST** `/api/service-desk/tickets`, **PUT / DELETE** `.../tickets/:id` - `{ consumerId, subject, description, category, priority, status, assignToMe? }`
- **POST** `/api/service-desk/tickets/:id/notes` - `{ text }`, internal

### Sign-in check
- **GET** `/api/auth/captcha` - `{ siteKey }` for Cloudflare Turnstile, or null when off. Browsers then send its token as `captcha` with the sign-in.

## First Account

There are no demo accounts. A new server creates its first Super User from `SUPER_USER_EMAIL` and `SUPER_USER_PASSWORD` in `.env`.

After 5 wrong passwords for one account from one address, sign-in answers `429` with `Retry-After` (seconds) for up to 15 minutes.

## Device Parameters Tracking

Each device includes detailed parameters:
- `batteryVoltage`: Voltage in volts
- `batteryCurrent`: Current draw in amps
- `batteryPercentage`: Battery level 0-100%
- `temperature`: Current temperature in °C
- `imei`: International Mobile Equipment Identity
- `imsi`: International Mobile Subscriber Identity
- `iccid`: Integrated Circuit Card Identifier
- `signalStrength`: Signal strength in dBm
- `gpsSatellites`: Number of GPS satellites in view
- `firmwareVersion`: Device firmware version

## Role-Based Access Control

| Endpoint | Admin | Manager | Operator | Viewer |
|----------|-------|---------|----------|--------|
| GET /users | ✓ | ✓ | - | - |
| POST /users | ✓ | - | - | - |
| PUT /users | ✓ | - | - | - |
| DELETE /users | ✓ | - | - | - |
| GET /devices | ✓ | ✓ | ✓ | - |
| POST /devices | ✓ | ✓ | - | - |
| PUT /devices | ✓ | ✓ | - | - |
| DELETE /devices | ✓ | - | - | - |
| GET /drivers | ✓ | ✓ | ✓ | - |
| POST /drivers | ✓ | ✓ | - | - |
| PUT /drivers | ✓ | ✓ | - | - |
| DELETE /drivers | ✓ | - | - | - |
| GET /assets | ✓ | ✓ | - | - |
| POST /assets | ✓ | ✓ | - | - |
| PUT /assets | ✓ | ✓ | - | - |
| DELETE /assets | ✓ | - | - | - |
| GET /overview | ✓ | ✓ | ✓ | - |
| GET /alerts | ✓ | ✓ | - | - |
| POST /telemetry | ✓ | ✓ | ✓ | - |
| GET /stream | ✓ | ✓ | ✓ | - |

## Database Notes

Currently using **in-memory storage** with JavaScript Maps:
- `users`: Map<userId, UserRecord>
- `devices`: Map<deviceId, DeviceRecord>
- `drivers`: Map<driverId, Driver>
- `assets`: Map<assetId, Asset>
- `sessions`: Map<token, AuthUser>

**For production**, replace with:
- Cloudflare D1 (SQLite)
- PostgreSQL
- MongoDB
- Firebase Firestore
- Any other persistent datastore

## Building & Running

```bash
# Build all packages
npm run build

# Start web app (http://localhost:3001)
npm run dev:web

# Start worker API (http://127.0.0.1:8788)
npm run dev:worker

# Both servers communicate via CORS proxy on /api route
```
