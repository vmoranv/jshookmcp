# 硬件与内核

域名：`hardware`

Windows 固件、PCI/USB 设备、驱动、GPU、磁盘与内核页表/物理内存检查域；内核能力依赖 BYOVD 驱动。

## Profile

- workflow
- full

## 典型场景

- 读取 SMBIOS/ACPI 固件表
- 枚举 PCI/USB/GPU/驱动
- 内核虚拟地址翻译与物理内存读取

## 常见组合

- hardware + process + memory
- hardware + debugger
- hardware + trace

## 工具清单（19）

| 工具 | 说明 |
| --- | --- |
| `hardware_smbios` | 通过 GetSystemFirmwareTable(RSMB) 读取并解码 SMBIOS/DMI 固件表，返回 BIOS、系统、主板、机箱、处理器、缓存和内存条结构及字符串表。仅 Windows、纯用户态、只读。 |
| `hardware_acpi_tables` | 通过 EnumSystemFirmwareTables + GetSystemFirmwareTable 枚举并解码 ACPI 固件表（FACP、DSDT、SSDT、APIC、MCFG 等），MCFG 会解析为 PCIe ECAM 段。DSDT/SSDT 较大，原始字节需显式开启。仅 Windows、只读。 |
| `hardware_pci_enum` | 通过 SetupAPI（Enumerator=PCI）枚举 PCI/PCIe 设备，返回实例 ID、厂商/设备/子系统 ID、类、服务、总线/设备/功能号和位置。用户态、只读。 |
| `hardware_pci_config_read` | 从 ACPI MCFG 描述的 PCIe ECAM 窗口读取 PCI 配置空间，返回 ID、命令/状态、类/版本、头类型、BAR 和中断字段。需要已激活的 BYOVD 物理内存驱动（JSHOOK_BYOVD_ENABLE=1 + 管理员）；Windows 没有通用用户态原始 PCI 配置读取 API。 |
| `hardware_pci_bars` | 从配置空间头解码一个设备的六个标准 PCI BAR，返回原始值、I/O 或 32/64 位内存类型、地址和预取位。不探测 BAR 大小（探测需要写入全 1），sizeProbed 恒为 false。前置条件与 hardware_pci_config_read 相同。 |
| `hardware_driver_list` | 通过 EnumDeviceDrivers 列出已加载的内核驱动/镜像，返回基址、基名和镜像路径，包括 ntoskrnl、HAL、文件系统过滤驱动、反作弊和第三方内核模块。用户态、只读，不加载或卸载驱动。 |
| `hardware_device_tree` | 通过 SetupAPI/CFGMGR32 枚举当前 Windows PnP 设备树，返回实例 ID、父节点、子节点、类、服务、位置、问题码和状态标志。可用 class 过滤查找外设驱动（USB、HIDClass、Net、Display、SCSIAdapter 等）。只读。 |
| `hardware_usb_tree` | 通过 SetupAPI（Enumerator=USB）枚举 USB 设备，返回 VID/PID、父端口路径、类、服务、位置和问题码。只读，不发送控制传输。 |
| `hardware_gpu_adapters` | 通过 CreateDXGIFactory1 与 IDXGIAdapter1::GetDesc1 枚举 DXGI 适配器，返回名称、PCI 厂商/设备/子系统 ID、专用/共享显存和 LUID。默认隐藏软件/远程适配器。仅 Windows、只读。 |
| `hardware_disk_smart` | 枚举物理磁盘并查询 STORAGE_DEVICE_DESCRIPTOR 与 STORAGE_PREDICT_FAILURE，返回厂商/型号/版本/序列号、总线类型和 SMART 故障预测。不支持旧式预测 IOCTL 的 NVMe/RAID 设备会返回限制说明。不写入；部分设备需要管理员。 |
| `hardware_device_ioctl` | 打开任意设备路径并发送一次 DeviceIoControl 请求，是驱动专用 IOCTL（存储、HID、USB、厂商控制面板）的底层入口。必须设置 allowDestructive=true；输入为十六进制，输出按 bytesReturned 截断。错误 IOCTL 可能挂起或崩溃设备栈，已有专用工具时优先使用专用工具。 |
| `hardware_etw_trace` | 通过 logman.exe 查看和控制 Windows ETW 跟踪会话：action=sessions 列出活动会话（只读），start 按 provider GUID/名称开始写入 .etl，stop 停止。改变会话状态需要 allowDestructive=true；参数不经过 shell。 |
| `hardware_byovd` | 管理 kernel_phys_read、kernel_va_to_pa、kernel_page_table_walk 和 hardware_pci_config_read 使用的 BYOVD 内核驱动。action=list 显示已知易受攻击驱动注册表，status 显示当前驱动，load/unload 改变内核状态，需要 JSHOOK_BYOVD_ENABLE=1、管理员、用户自备驱动文件和 allowDestructive=true。不捆绑任何驱动二进制。 |
| `kernel_phys_read` | 通过已激活的 BYOVD 物理内存驱动读取物理内存，返回十六进制/base64 数据和字节数。需要 Windows、JSHOOK_BYOVD_ENABLE=1、管理员和已加载驱动（hardware_byovd action=load）。这是高权限原语，建议先用 kernel_va_to_pa 或 kernel_page_table_walk 校验地址。 |
| `kernel_va_to_pa` | 通过 BYOVD 驱动读取内核 x64 页表，将内核虚拟地址翻译为物理地址。省略 dirBase 时通过自引用项解析内核 PML4。返回每一级页表、物理地址和页大小。 |
| `kernel_page_table_walk` | 遍历一个虚拟地址的 x64 页表，返回 PML4/PDPT/PD/PT 每一级的 present、writable、user、NX、大页和 PFN 字段。提供 dirBase 可遍历任意进程/客户机 CR3；省略时自动解析内核 PML4。需要 BYOVD 物理访问。 |
| `hardware_usb_descriptors` | 检查一个 USB 设备及其 HID 子设备：VID/PID、HID 属性（HIDD_ATTRIBUTES 的厂商/产品/版本）、HID caps（usage page、报告长度、按钮/数值 caps），通过 HidD_GetAttributes + HidD_GetPreparsedData 读取。原始 USB 描述符需要 Hub IOCTL 通道，在 GUID_DEVINTERFACE_USB_HUB 未注册的主机上不可达——非 HID 设备返回明确的限制说明。instanceId 来自 hardware_usb_tree。 |
| `hardware_hid_report` | 通过 CM_Get_Device_Interface_ListW 枚举 HID 设备接口（GUID_DEVINTERFACE_HID），用 hid.dll 读取每个设备的 HID 属性（VID/PID/版本）、HIDP_CAPS（usage page、usage、报告字节长度）和解析后的输入按钮/数值 caps。提供原始描述符且 decode=true 时把二进制描述符解析为条目列表。查看键盘/鼠标/数字化仪上报内容的标准方式。 |
| `kernel_msr_read` | 通过已激活 BYOVD 驱动的专用 MSR IOCTL（RTCore64 0x80002050、ThrottleStop 0x80006448）按索引读取 MSR。list=true 返回常用检查 MSR（EFER、PAT、SYSENTER_*、TSC、能耗计数器）。MSR 无法通过物理内存 IOCTL 读取；没有 ioctlReadMsr 的驱动返回 PREREQUISITE 错误。 |
