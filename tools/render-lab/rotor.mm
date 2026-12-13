// Build as C++17 for a CPU rasterizer, or Objective-C++ with Foundation and Metal.
// Emits tightly packed RGBA frames to stdout. No file or network inputs.
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <vector>
#ifdef __OBJC__
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#endif

// The same point shader is compiled by the CPU and Metal frontends.
#define RASTER_PROGRAM(...) __VA_ARGS__
#define RASTER_STRING(...) #__VA_ARGS__
#define ROTOR(FORM) FORM( \
  float x = (2.f * px - w) / h, y = (2.f * py - h) / h; \
  float r = sqrt(x*x + y*y), a = atan2(y,x); \
  float ring = floor(r*10.f), parity = fmod(ring,2.f); \
  float phase = a + t * (1.f - 2.f*parity) + .3f*ring; \
  float sector = sin((4.f+ring)*phase); \
  float edge = fabs(r*10.f-ring-.48f); \
  float light = .68f + .26f*cos(a+1.f) + .06f*sin(r*60.f); \
  float flash = exp(-60.f*(r-wave)*(r-wave)); \
  float glow = .10f*flash + .09f/(1.f+3.f*r*r); \
  float red = .025f+glow, green = .068f+glow, blue = .117f+glow; \
  if (ring>0.f && ring<9.f && edge<.38f && sector>-.77f) { \
    float f = (ring+1.f)/10.f; \
    red = (.10f + .30f*f + .45f*flash)*light; \
    green = (.55f + .29f*f + .12f*flash)*light; \
    blue = (.60f + .34f*f)*light; \
    if (ring==accent || flash>.78f) {red=.99f;green=.62f;blue=.22f;} \
    if (edge>.32f) {red*=.72f;green*=.73f;blue*=.76f;} \
  } else if (r<.071f) {red=1.f;green=.83f;blue=.56f;} \
)
#ifdef __OBJC__
static const char* shader =
  "#include <metal_stdlib>\nusing namespace metal;\n"
  "kernel void rotor(device uchar4 *dst [[buffer(0)]], constant float *p [[buffer(1)]], uint2 pos [[thread_position_in_grid]]) {"
  "float w=p[0],h=p[1],t=p[2],wave=p[3],accent=p[4],px=pos.x+.5f,py=pos.y+.5f;"
  "if(pos.x>=uint(w)||pos.y>=uint(h))return;"
  ROTOR(RASTER_STRING)
  "dst[pos.y*uint(w)+pos.x]=uchar4(red*255.f,green*255.f,blue*255.f,255);}";
#endif

int main(int argc,char** argv) {
  if(argc!=6)return 2;
  const int w=atoi(argv[1]), h=atoi(argv[2]), frames=atoi(argv[3]), accent=atoi(argv[4]);
  const float turns=atof(argv[5]);
  if(w<1||w>1920||h<1||h>1080||frames<1||frames>1800)return 2;
  const size_t size=4*w*h;
#ifdef __OBJC__
  @autoreleasepool {
  id<MTLDevice> device=MTLCreateSystemDefaultDevice();
  if(!device){fprintf(stderr,"Metal device unavailable\n");return 3;}
  NSError* err=nil;
  id<MTLLibrary> library=[device newLibraryWithSource:[NSString stringWithUTF8String:shader] options:nil error:&err];
  id<MTLComputePipelineState> pipeline=library?[device newComputePipelineStateWithFunction:[library newFunctionWithName:@"rotor"] error:&err]:nil;
  if(!pipeline){fprintf(stderr,"%s\n",err.localizedDescription.UTF8String);return 4;}
  id<MTLCommandQueue> queue=[device newCommandQueue];
  id<MTLBuffer> buffer=[device newBufferWithLength:size options:MTLResourceStorageModeShared];
  if(!queue||!buffer)return 5;
  auto bytes=static_cast<unsigned char*>(buffer.contents);
#else
  std::vector<unsigned char> storage(size);
  auto bytes=storage.data();
#endif
  for(int i=0;i<frames;++i) {
    float progress=float(i)/frames, t=progress*turns*6.283185f, wave=.02f+.98f*progress;
#ifdef __OBJC__
    @autoreleasepool {
      float values[]={float(w),float(h),t,wave,float(accent)};
      id<MTLCommandBuffer> command=[queue commandBuffer];
      id<MTLComputeCommandEncoder> encoder=[command computeCommandEncoder];
      [encoder setComputePipelineState:pipeline];
      [encoder setBuffer:buffer offset:0 atIndex:0];
      [encoder setBytes:values length:sizeof(values) atIndex:1];
      [encoder dispatchThreadgroups:MTLSizeMake((w+15)/16,(h+15)/16,1) threadsPerThreadgroup:MTLSizeMake(16,16,1)];
      [encoder endEncoding]; [command commit]; [command waitUntilCompleted];
      if(command.status!=MTLCommandBufferStatusCompleted)return 6;
    }
#else
    for(int k=0;k<w*h;k++){
      float px=k%w+.5f,py=k/w+.5f;
      ROTOR(RASTER_PROGRAM)
      bytes[k*4]=red*255.f;bytes[k*4+1]=green*255.f;bytes[k*4+2]=blue*255.f;bytes[k*4+3]=255;
    }
#endif
    if(fwrite(bytes,1,size,stdout)!=size)return 7;
  }
#ifdef __OBJC__
  }
#endif
  return 0;
}
