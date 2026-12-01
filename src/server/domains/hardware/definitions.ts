import type { Tool } from '@modelcontextprotocol/server';
import { tool } from '@server/registry/tool-builder';

export const hardwareTools: Tool[] = [
  tool('hardware_smbios', (t) =>
    t
      .desc(
        'Read and decode the SMBIOS/DMI firmware tables through GetSystemFirmwareTable(RSMB). ' +
          'Returns BIOS, system, baseboard, chassis, processor, cache and memory-device structures with ' +
          'typed fields and string tables. Windows-only, user-mode, read-only.',
      )
      .number(
        'type',
        'Only return structures of this SMBIOS type (e.g. 0=BIOS, 1=System, 17=MemoryDevice)',
      )
      .boolean('includeStrings', 'Include each structure string table (default: true)')
      .query(),
  ),
  tool('hardware_acpi_tables', (t) =>
    t
      .desc(
        'Enumerate and decode ACPI firmware tables (FACP, DSDT, SSDT, APIC, MCFG, ...) using ' +
          'EnumSystemFirmwareTables + GetSystemFirmwareTable. MCFG tables are parsed into PCIe ECAM ' +
          'segments. Raw bytes are opt-in because DSDT/SSDT tables are large. Windows-only, read-only.',
      )
      .string('signature', 'Only return this 4-character ACPI signature (e.g. "FACP" or "MCFG")')
      .boolean('includeRaw', 'Include each table raw bytes as hex (default: false)')
      .query(),
  ),
  tool('hardware_pci_enum', (t) =>
    t
      .desc(
        'Enumerate PCI/PCIe devices through SetupAPI (Enumerator=PCI). Returns instance id, vendor/device/' +
          'subsystem ids, class, service, bus/device/function and location. User-mode, read-only.',
      )
      .string('vendorId', 'Filter by 4-hex-digit PCI vendor id (e.g. "10DE")')
      .string('deviceId', 'Filter by 4-hex-digit PCI device id')
      .string('className', 'Filter by Windows device class name (case-insensitive substring)')
      .number('limit', 'Maximum devices to return (default: 500, max: 2000)', {
        minimum: 1,
        maximum: 2000,
      })
      .query(),
  ),
  tool('hardware_pci_config_read', (t) =>
    t
      .desc(
        'Read PCI configuration space from the PCIe ECAM window described by ACPI MCFG. ' +
          'Requires an active BYOVD physical-memory driver (JSHOOK_BYOVD_ENABLE=1 + administrator); ' +
          'there is no general user-mode API for raw PCI config reads on Windows. Returns IDs, command/status, ' +
          'class/revision, header type, BARs and interrupt fields.',
      )
      .number('bus', 'PCI bus number (0-255)')
      .number('device', 'PCI device number (0-31)')
      .number('function', 'PCI function number (0-7)')
      .number('offset', 'Byte offset into config space (default: 0, max: 0xFFF)', {
        minimum: 0,
        maximum: 4095,
      })
      .number('length', 'Bytes to read (default: 256, max: 4096)', { minimum: 1, maximum: 4096 })
      .required('bus', 'device', 'function')
      .query(),
  ),
  tool('hardware_pci_bars', (t) =>
    t
      .desc(
        'Decode the six standard PCI BAR slots for one device from its config-space header. ' +
          'Reports raw value, I/O vs 32/64-bit memory kind, address and prefetchable bit. Sizes are not probed ' +
          '(probing writes all-ones to the BAR); sizeProbed is always false. Uses the same ECAM/BYOVD prerequisite ' +
          'as hardware_pci_config_read.',
      )
      .number('bus', 'PCI bus number (0-255)')
      .number('device', 'PCI device number (0-31)')
      .number('function', 'PCI function number (0-7)')
      .required('bus', 'device', 'function')
      .query(),
  ),
  tool('hardware_driver_list', (t) =>
    t
      .desc(
        'List loaded kernel drivers/images via EnumDeviceDrivers. Returns base address, base name and image path ' +
          'for ntoskrnl, HAL, filesystem filter drivers, anti-cheat and third-party kernel modules. ' +
          'User-mode, read-only; no driver is loaded or unloaded.',
      )
      .string('filter', 'Case-insensitive substring filter over baseName/fileName')
      .number('limit', 'Maximum drivers to return (default: 500)', { minimum: 1, maximum: 4096 })
      .query(),
  ),
  tool('hardware_device_tree', (t) =>
    t
      .desc(
        'Enumerate the present Windows PnP device tree through SetupAPI/CFGMGR32. Returns instance id, parent, ' +
          'children, class, service, location, problem code and status flags. Use the class filter to find ' +
          'peripheral drivers (USB, HIDClass, Net, Display, SCSIAdapter, ...). Read-only.',
      )
      .string('className', 'Filter by device class name (case-insensitive substring)')
      .string('service', 'Filter by kernel service name (case-insensitive substring)')
      .number('limit', 'Maximum devices to return (default: 500, max: 2000)', {
        minimum: 1,
        maximum: 2000,
      })
      .query(),
  ),
  tool('hardware_usb_tree', (t) =>
    t
      .desc(
        'Enumerate USB devices (SetupAPI Enumerator=USB) with VID/PID, parent port path, class, service, ' +
          'location and problem code. Read-only; no control transfers are issued.',
      )
      .number('limit', 'Maximum USB devices to return (default: 200, max: 1000)', {
        minimum: 1,
        maximum: 1000,
      })
      .query(),
  ),
  tool('hardware_gpu_adapters', (t) =>
    t
      .desc(
        'Enumerate DXGI adapters via CreateDXGIFactory1 and IDXGIAdapter1::GetDesc1. Returns adapter name, ' +
          'PCI vendor/device/subsystem ids, dedicated/shared memory and LUID. Software/remote adapters are hidden ' +
          'unless includeSoftware=true. Windows-only, read-only.',
      )
      .boolean('includeSoftware', 'Include software/remote DXGI adapters (default: false)')
      .query(),
  ),
  tool('hardware_disk_smart', (t) =>
    t
      .desc(
        'Enumerate physical drives and query STORAGE_DEVICE_DESCRIPTOR plus STORAGE_PREDICT_FAILURE. Returns ' +
          'vendor/product/revision/serial, bus type and SMART failure prediction. NVMe/RAID devices that do not ' +
          'support the legacy predict-failure IOCTL report a limitation. No writes; some devices require administrator.',
      )
      .number('maxDrives', 'Highest PhysicalDrive index to probe (default: 16, max: 32)', {
        minimum: 1,
        maximum: 32,
      })
      .query(),
  ),
  tool('hardware_device_ioctl', (t) =>
    t
      .desc(
        'Open an arbitrary device path and issue one DeviceIoControl request. This is the low-level escape hatch for ' +
          'driver-specific IOCTLs (storage, HID, USB, vendor control panels) that no dedicated tool wraps. ' +
          'Requires allowDestructive=true; input is hex, output is hex truncated to bytesReturned. ' +
          'A wrong IOCTL can hang or crash the device stack — prefer a dedicated tool when one exists.',
      )
      .string(
        'devicePath',
        'Device path, e.g. "\\\\\\\\.\\\\PhysicalDrive0" or a vendor device symlink',
      )
      .string('ioctl', 'IOCTL control code as hex ("0x2D1400") or decimal')
      .string('inputHex', 'Optional input buffer as hex (whitespace/0x prefixes are stripped)')
      .number('outputSize', 'Output buffer size in bytes (default: 4096, max: 1 MiB)', {
        minimum: 0,
        maximum: 1048576,
      })
      .boolean('readOnly', 'Open with GENERIC_READ only (default: false)')
      .boolean('allowDestructive', 'Must be true to issue the IOCTL')
      .required('devicePath', 'ioctl', 'allowDestructive')
      .destructive(),
  ),
  tool('hardware_etw_trace', (t) =>
    t
      .desc(
        'Inspect and control Windows ETW trace sessions through logman.exe. action=sessions lists active sessions ' +
          '(read-only); action=start starts a trace for a provider GUID/name writing to an .etl file; action=stop ' +
          'stops it. Actions that change trace state require allowDestructive=true. Arguments are passed without a shell.',
      )
      .enum(
        'action',
        ['sessions', 'start', 'stop'],
        'sessions=list active ETW sessions, start=begin trace, stop=end trace',
      )
      .string('sessionName', 'ETW session name (required for start/stop)')
      .string('provider', 'ETW provider GUID or simple name (required for start)')
      .string('outputPath', 'ETL output path (required for start)')
      .boolean('allowDestructive', 'Required for start/stop')
      .required('action'),
  ),
  tool('hardware_byovd', (t) =>
    t
      .desc(
        'Manage the BYOVD kernel driver used by kernel_phys_read, kernel_va_to_pa, kernel_page_table_walk and ' +
          'hardware_pci_config_read. action=list shows the known vulnerable-driver registry; status shows the active ' +
          'driver; load/unload change kernel state and require JSHOOK_BYOVD_ENABLE=1, administrator, a user-supplied ' +
          'driver binary and allowDestructive=true. No driver binaries are bundled.',
      )
      .enum('action', ['list', 'status', 'load', 'unload'], 'Driver lifecycle and capability query')
      .string('driverName', 'Registry driver name for action=load (e.g. "RTCore64")')
      .boolean('allowDestructive', 'Required for load/unload')
      .required('action')
      .destructive(),
  ),
  tool('kernel_phys_read', (t) =>
    t
      .desc(
        'Read physical memory through the active BYOVD physical-memory driver. Returns hex/base64 data and byte count. ' +
          'Requires Windows, JSHOOK_BYOVD_ENABLE=1, administrator and a loaded driver (hardware_byovd action=load). ' +
          'This is a privileged primitive; use kernel_va_to_pa or kernel_page_table_walk to validate addresses first.',
      )
      .string('address', 'Physical address (hex or decimal string)')
      .number('size', 'Bytes to read (1..1048576)', { minimum: 1, maximum: 1048576 })
      .enum('format', ['hex', 'base64'], 'Output encoding (default: hex)', { default: 'hex' })
      .required('address', 'size')
      .destructive(),
  ),
  tool('kernel_va_to_pa', (t) =>
    t
      .desc(
        'Translate a kernel virtual address to a physical address by walking the kernel x64 page tables read through ' +
          'the active BYOVD driver. Resolves the kernel PML4 via the self-reference entry when dirBase is omitted. ' +
          'Returns every page-table level plus the physical address and page size.',
      )
      .string(
        'virtualAddress',
        'Virtual address (hex or decimal string, e.g. "0xFFFFF80012345678")',
      )
      .string(
        'dirBase',
        'Optional PML4 physical base (CR3) to use instead of auto-resolving the kernel PML4',
      )
      .required('virtualAddress')
      .readOnly(),
  ),
  tool('kernel_page_table_walk', (t) =>
    t
      .desc(
        'Walk the x64 page table for one virtual address and return each level (PML4/PDPT/PD/PT) with present, ' +
          'writable, user, NX, large-page and PFN fields. With dirBase, walks an arbitrary process/guest CR3; without it, ' +
          'auto-resolves the kernel PML4. This is the inspection form of kernel_va_to_pa. Requires BYOVD physical access.',
      )
      .string('virtualAddress', 'Virtual address (hex or decimal string)')
      .string('dirBase', 'Optional PML4 physical base (CR3); defaults to the kernel PML4')
      .required('virtualAddress')
      .readOnly(),
  ),
  tool('hardware_usb_descriptors', (t) =>
    t
      .desc(
        'Inspect one USB device and its HID children: VID/PID, HID attributes (vendor id, product id, version ' +
          'from HIDD_ATTRIBUTES), HID caps (usage page, report lengths, button/value caps) via HidD_GetAttributes ' +
          '+ HidD_GetPreparsedData. Raw USB descriptors need the kernel bus driver route, which is not reachable on ' +
          'hosts where the USB bus interface GUID is unregistered — non-HID devices return an explicit limitation. ' +
          'instanceId comes from hardware_usb_tree.',
      )
      .string(
        'instanceId',
        'USB device instance id (USB\\VID_xxxx&PID_yyyy&...) from hardware_usb_tree',
      )
      .required('instanceId')
      .query(),
  ),
  tool('hardware_hid_report', (t) =>
    t
      .desc(
        'Enumerate HID device interfaces (GUID_DEVINTERFACE_HID via CM_Get_Device_Interface_ListW) and read each ' +
          "device's HID attributes (VID/PID/version), HIDP_CAPS (usage page, usage, report byte lengths) and parsed " +
          'input button/value caps through hid.dll. With decode=true and a raw descriptor, the binary descriptor is ' +
          'parsed into main/global/local items. The standard way to see what a keyboard/mouse/digitizer reports.',
      )
      .number('limit', 'Maximum HID devices to return (default: 50, max: 200)', {
        minimum: 1,
        maximum: 200,
      })
      .boolean('decode', 'Decode raw report descriptors into item lists (default: false)')
      .query(),
  ),
  tool('kernel_msr_read', (t) =>
    t
      .desc(
        "Read a model-specific register (MSR) by index through the active BYOVD driver's dedicated MSR IOCTL " +
          '(RTCore64 0x80002050, ThrottleStop 0x80006448). list=true returns the common inspection MSRs ' +
          '(EFER, PAT, SYSENTER_*, TSC, energy counters). MSRs cannot be read via physical-memory IOCTLs; ' +
          'drivers without ioctlReadMsr return a PREREQUISITE error.',
      )
      .string('index', 'MSR index as hex or decimal (e.g. "0xC0000080" for EFER)')
      .boolean('list', 'List common MSR indices instead of reading one (default: false)')
      .readOnly(),
  ),
];
