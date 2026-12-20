# File Structure

All integers are stored in little-endian format.

```
┌─────────────────────────────────┐
│           File Header           │ 8 bytes
├─────────────────────────────────┤
│          Record Zone            │ Variable length
├─────────────────────────────────┤
│           Index Zone            │ 7 bytes × n entries
└─────────────────────────────────┘
```

## File Header Detail

```
┌───────────────┬───────────────┐
│ First Index   │  Last Index   │
│   Offset      │    Offset     │
│   4 bytes     │    4 bytes    │
└───────────────┴───────────────┘
```

## Record Zone Entry Detail

All strings are GBK encoded and null-terminated.

```
┌──────────┬───────────┬──────────┐
│  End IP  │  Country  │   Area   │
│ 4 bytes  │ Variable  │ Variable │
└──────────┴───────────┴──────────┘

A. Direct String:
┌─────────────┬───┐
│   String    │ 0 │ 
└─────────────┴───┘

B. Redirect Mode 1 (0x01):
┌────┬───────────┐
│ 01 │  Offset   │ → Points to [Country][Area]
└────┴───────────┘
     3 bytes

C. Redirect Mode 2 (0x02):
┌────┬───────────┐
│ 02 │  Offset   │
└────┴───────────┘
     3 bytes
```

## Index Zone Entry Detail

```
┌──────────────┬─────────────┐
│   Start IP   │   Offset    │
│   4 bytes    │   3 bytes   │
└──────────────┴─────────────┘
                 Points to Record Zone
```

## Link

- https://web.archive.org/web/20140423114336/http://lumaqq.linuxsir.org/article/qqwry_format_detail.html

## 兼容打包约束

打包器会在构建阶段按起始地址排序，并合并相邻且国家、地区完全相同的区间。重复的组合优先使用 `0x01` 重定向，共享字符串池。单次出现的短记录直接保存字符串，较长记录使用 `0x02` 分别指向国家和地区字符串。字符串池会复用完全相同的字符串以及可安全复用的后缀。

索引偏移、`0x01` 偏移和 `0x02` 偏移均为 3 字节绝对文件偏移，最大值是 `0xFFFFFF`。打包器会在写入每一个指针前检查该边界，超出时直接报错，避免生成被截断且无法读取的文件。该协议没有扩展偏移或分段机制，记录区和字符串池的总地址跨度因此受约 16 MiB 限制。


生产构建在检测到 24 位容量不足时会重试一次，将含 slash 的 area 规范为 slash 前的主标签，例如 `电信/某机构` 变为 `电信`。不含 slash 的 area 和 country 保持原值，客户端仍可读取标准 QQWry 文件。该回退只丢失 slash 后的详情，构建日志会明确记录。
