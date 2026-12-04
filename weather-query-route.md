# 天气查询最优路线（默认杭州）

> 依据 2026-12-04 15:00 前后实测抓取整理。默认城市杭州：中国天气网代码 `101210101`，坐标 30.25N / 120.21E，时区 `Asia/Shanghai`。

## 一、三步路线

| 步骤 | 源 | 取什么 | 备注 |
|---|---|---|---|
| 1 | [中国天气网 1 日页](https://www.weather.com.cn/weather1d/101210101.shtml) | 顶部「HH:MM 实况」：当前气温、相对湿度、风力风向、AQI 与等级；「N日白天/夜间」：天气现象、预报高低温、风力等级、日出日落；生活指数：穿衣/紫外线/感冒/运动 | 页面自带「数据来源 中央气象台」与更新时间，一次开页即可覆盖 6 个字段中的 5 个 |
| 2 | [中央气象台城市页](https://www.nmc.cn/publish/forecast/AZJ/hangzhou.html) | **体感温度**（唯一稳定给该字段的官方源）、7 天预报、逐 3 小时气温/降水/风速/风向/湿度 | 用逐 3 小时数据判断降雨起始时段 |
| 3 | [Open-Meteo API](https://api.open-meteo.com/v1/forecast?latitude=30.25&longitude=120.21&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,wind_direction_10m,wind_gusts_10m&hourly=precipitation_probability&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,weather_code&timezone=Asia%2FShanghai&forecast_days=1) | **降水概率百分比**（官方三家都不给）、阵风 | 模型源，交付时必须标注为模型值；`weather_code` 为 WMO 码：0 晴 / 1–3 多云 / 61–65 雨 |

7 天趋势另开同站 [中国天气网 7 日页](https://www.weather.com.cn/weather/101210101.shtml)。

## 二、口径校验（易踩的坑）

- 空气质量以 **AQI 数值**为准。中国天气网与墨迹报 AQI 104 轻度污染时，中央气象台页面仍可能标「良」，不要直接引用后者等级。
- 中国天气网 7 日页顶部的「最高/最低气温」是**过去 24 小时实况曲线**，不是当日预报值，勿混用。
- 高低温以中国天气网为准，和风天气、墨迹可做一致性交叉比对（2026-12-04 四家一致为 25/16℃）。
- 取不到的字段写「未取到」，不以模型值冒充官方值。

## 三、失效源清单（避免重复试错）

- 和风天气 `/weather/hangzhou-101210101.html` 可用但无降水概率；`/hourly/`、`/precipitation/` 子页 404。
- `tianqi.moji.com` 城市页可用（AQI 与预报齐全），`/hourly/` 路径 404。
- AccuWeather、weather.com 的杭州城市 ID 会跳转到错误城市（实测命中松柏镇、芝瑞镇、涵江区），ID 未核实前不用。
- 中国天气网 `/air/101210101.shtml` 为 404，空气质量直接取 1 日页内数值。

## 四、交付字段模板

固定七项，各带来源与更新时间：当前气温、体感温度、天气状况、今日最高/最低、降水概率、风力风向、空气质量。末尾附一句穿衣/出行建议 + 未来数日降温或降水提示。
