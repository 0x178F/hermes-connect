import { View } from 'react-native'

export function ContextRing({
  pct,
  color,
  trackColor,
}: {
  pct: number
  color: string
  trackColor: string
}) {
  const clamped = Math.max(0, Math.min(100, pct))
  const size = 12
  const half = size / 2
  const border = 1.8
  const rightDeg = -135 + Math.min(clamped, 50) * 3.6
  const leftDeg = -135 + Math.max(0, clamped - 50) * 3.6

  return (
    <View style={{ width: size, height: size }}>
      <View
        style={{
          width: size,
          height: size,
          borderRadius: half,
          borderWidth: border,
          borderColor: trackColor,
        }}
      />
      <View
        style={{
          position: 'absolute',
          top: 0,
          right: 0,
          width: half,
          height: size,
          overflow: 'hidden',
        }}
      >
        <View
          style={{
            width: size,
            height: size,
            borderRadius: half,
            borderWidth: border,
            borderColor: 'transparent',
            borderTopColor: clamped > 0 ? color : 'transparent',
            borderRightColor: clamped > 0 ? color : 'transparent',
            right: half,
            transform: [{ rotateZ: `${rightDeg}deg` }],
          }}
        />
      </View>
      {clamped > 50 ? (
        <View
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            width: half,
            height: size,
            overflow: 'hidden',
          }}
        >
          <View
            style={{
              width: size,
              height: size,
              borderRadius: half,
              borderWidth: border,
              borderColor: 'transparent',
              borderBottomColor: color,
              borderLeftColor: color,
              transform: [{ rotateZ: `${leftDeg}deg` }],
            }}
          />
        </View>
      ) : null}
    </View>
  )
}
