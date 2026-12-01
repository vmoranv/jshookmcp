# Hardware

Domain: `hardware`

Windows firmware, PCI/USB devices, drivers, GPUs, disks, and kernel page-table/physical-memory inspection. Kernel primitives require a BYOVD driver.

## Profiles

- workflow
- full

## Typical scenarios

- Read SMBIOS/ACPI firmware tables
- Enumerate PCI/USB/GPU devices and loaded drivers
- Translate kernel virtual addresses and read physical memory

## Common combinations

- hardware + process + memory
- hardware + debugger
- hardware + trace

## Full tool list (19)

| Tool | Description |
| --- | --- |
| `hardware_smbios` | Read and decode the SMBIOS/DMI firmware tables through GetSystemFirmwareTable(RSMB). Returns BIOS, system, baseboard, chassis, processor, cache and memory-device structures with typed fields and string tables. Windows-only, user-mode, read-only. |
| `hardware_acpi_tables` | Enumerate and decode ACPI firmware tables (FACP, DSDT, SSDT, APIC, MCFG, ...) using EnumSystemFirmwareTables + GetSystemFirmwareTable. MCFG tables are parsed into PCIe ECAM segments. Raw bytes are opt-in because DSDT/SSDT tables are large. Windows-only, read-only. |
| `hardware_pci_enum` | Enumerate PCI/PCIe devices through SetupAPI (Enumerator=PCI). Returns instance id, vendor/device/subsystem ids, class, service, bus/device/function and location. User-mode, read-only. |
| `hardware_pci_config_read` | Read PCI configuration space from the PCIe ECAM window described by ACPI MCFG. Requires an active BYOVD physical-memory driver (JSHOOK_BYOVD_ENABLE=1 + administrator); there is no general user-mode API for raw PCI config reads on Windows. Returns IDs, command/status, class/revision, header type, BARs and interrupt fields. |
| `hardware_pci_bars` | Decode the six standard PCI BAR slots for one device from its config-space header. Reports raw value, I/O vs 32/64-bit memory kind, address and prefetchable bit. Sizes are not probed (probing writes all-ones to the BAR); sizeProbed is always false. Uses the same ECAM/BYOVD prerequisite as hardware_pci_config_read. |
| `hardware_driver_list` | List loaded kernel drivers/images via EnumDeviceDrivers. Returns base address, base name and image path for ntoskrnl, HAL, filesystem filter drivers, anti-cheat and third-party kernel modules. User-mode, read-only; no driver is loaded or unloaded. |
| `hardware_device_tree` | Enumerate the present Windows PnP device tree through SetupAPI/CFGMGR32. Returns instance id, parent, children, class, service, location, problem code and status flags. Use the class filter to find peripheral drivers (USB, HIDClass, Net, Display, SCSIAdapter, ...). Read-only. |
| `hardware_usb_tree` | Enumerate USB devices (SetupAPI Enumerator=USB) with VID/PID, parent port path, class, service, location and problem code. Read-only; no control transfers are issued. |
| `hardware_gpu_adapters` | Enumerate DXGI adapters via CreateDXGIFactory1 and IDXGIAdapter1::GetDesc1. Returns adapter name, PCI vendor/device/subsystem ids, dedicated/shared memory and LUID. Software/remote adapters are hidden unless includeSoftware=true. Windows-only, read-only. |
| `hardware_disk_smart` | Enumerate physical drives and query STORAGE_DEVICE_DESCRIPTOR plus STORAGE_PREDICT_FAILURE. Returns vendor/product/revision/serial, bus type and SMART failure prediction. NVMe/RAID devices that do not support the legacy predict-failure IOCTL report a limitation. No writes; some devices require administrator. |
| `hardware_device_ioctl` | Open an arbitrary device path and issue one DeviceIoControl request. This is the low-level escape hatch for driver-specific IOCTLs (storage, HID, USB, vendor control panels) that no dedicated tool wraps. Requires allowDestructive=true; input is hex, output is hex truncated to bytesReturned. A wrong IOCTL can hang or crash the device stack — prefer a dedicated tool when one exists. |
| `hardware_etw_trace` | Inspect and control Windows ETW trace sessions through logman.exe. action=sessions lists active sessions (read-only); action=start starts a trace for a provider GUID/name writing to an .etl file; action=stop stops it. Actions that change trace state require allowDestructive=true. Arguments are passed without a shell. |
| `hardware_byovd` | Manage the BYOVD kernel driver used by kernel_phys_read, kernel_va_to_pa, kernel_page_table_walk and hardware_pci_config_read. action=list shows the known vulnerable-driver registry; status shows the active driver; load/unload change kernel state and require JSHOOK_BYOVD_ENABLE=1, administrator, a user-supplied driver binary and allowDestructive=true. No driver binaries are bundled. |
| `kernel_phys_read` | Read physical memory through the active BYOVD physical-memory driver. Returns hex/base64 data and byte count. Requires Windows, JSHOOK_BYOVD_ENABLE=1, administrator and a loaded driver (hardware_byovd action=load). This is a privileged primitive; use kernel_va_to_pa or kernel_page_table_walk to validate addresses first. |
| `kernel_va_to_pa` | Translate a kernel virtual address to a physical address by walking the kernel x64 page tables read through the active BYOVD driver. Resolves the kernel PML4 via the self-reference entry when dirBase is omitted. Returns every page-table level plus the physical address and page size. |
| `kernel_page_table_walk` | Walk the x64 page table for one virtual address and return each level (PML4/PDPT/PD/PT) with present, writable, user, NX, large-page and PFN fields. With dirBase, walks an arbitrary process/guest CR3; without it, auto-resolves the kernel PML4. This is the inspection form of kernel_va_to_pa. Requires BYOVD physical access. |
| `hardware_usb_descriptors` | Inspect one USB device and its HID children: VID/PID, HID attributes (vendor id, product id, version from HIDD_ATTRIBUTES), HID caps (usage page, report lengths, button/value caps) via HidD_GetAttributes + HidD_GetPreparsedData. Raw USB descriptors need the kernel bus driver route, which is not reachable on hosts where the USB bus interface GUID is unregistered — non-HID devices return an explicit limitation. instanceId comes from hardware_usb_tree. |
| `hardware_hid_report` | Enumerate HID device interfaces (GUID_DEVINTERFACE_HID via CM_Get_Device_Interface_ListW) and read each device's HID attributes (VID/PID/version), HIDP_CAPS (usage page, usage, report byte lengths) and parsed input button/value caps through hid.dll. With decode=true and a raw descriptor, the binary descriptor is parsed into main/global/local items. The standard way to see what a keyboard/mouse/digitizer reports. |
| `kernel_msr_read` | Read a model-specific register (MSR) by index through the active BYOVD driver's dedicated MSR IOCTL (RTCore64 0x80002050, ThrottleStop 0x80006448). list=true returns the common inspection MSRs (EFER, PAT, SYSENTER_*, TSC, energy counters). MSRs cannot be read via physical-memory IOCTLs; drivers without ioctlReadMsr return a PREREQUISITE error. |
