"""Self-contained Blender scene. Arguments after -- are numbers supplied by Render Lab."""
import bpy
import math
import os
import sys
from mathutils import Vector

width, height, frames, count, turns, quality = map(float, sys.argv[sys.argv.index("--")+1:])
width, height, frames, count = map(int, (width, height, frames, count))
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = 16 if quality else 3
scene.cycles.max_bounces = 3
scene.cycles.use_denoising = True
scene.cycles.denoiser = "OPENIMAGEDENOISE"
scene.render.use_persistent_data = True
scene.render.resolution_x, scene.render.resolution_y = width, height
scene.render.resolution_percentage = 100
scene.render.fps = 30
scene.render.image_settings.file_format = 'PNG'
scene.render.filepath = '//frame-'
scene.frame_start, scene.frame_end = 1, frames
scene.world = bpy.data.worlds.new("Studio")
scene.world.use_nodes = True
world_tree = scene.world.node_tree
world_tree.nodes.clear()
sky = world_tree.nodes.new("ShaderNodeBackground")
sky.inputs["Color"].default_value = (.15, .19, .26, 1.)
sky.inputs["Strength"].default_value = .55
world_tree.links.new(sky.outputs["Background"], world_tree.nodes.new("ShaderNodeOutputWorld").inputs["Surface"])
scene.view_settings.view_transform = 'AgX'

def material(name, color, metallic=0.):
    m = bpy.data.materials.new(name)
    # Cycles reads the shader graph. Viewport swatches alone leave Blender 5's default white surface.
    m.use_nodes = True
    tree = m.node_tree
    tree.nodes.clear()
    bsdf = tree.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (*color, 1.)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = .28 if metallic else .72
    tree.links.new(bsdf.outputs["BSDF"], tree.nodes.new("ShaderNodeOutputMaterial").inputs["Surface"])
    m.diffuse_color = (*color, 1.)
    return m

def aim(obj, point=(0, 0, 0)):
    obj.rotation_euler = (Vector(point)-obj.location).to_track_quat('-Z', 'Y').to_euler()

brass = material("Signal", (1., .34, .029), .44)
glass = material("Ceramic", (.08, .44, .54), .2)
graphite = material("Graphite", (.027, .046, .08))
bpy.ops.mesh.primitive_plane_add(size=100, location=(0, 0, -2.25))
bpy.context.object.data.materials.append(graphite)
bpy.ops.object.camera_add(location=(6, -8, 5.7))
scene.camera = bpy.context.object
scene.camera.data.type = 'ORTHO'
scene.camera.data.ortho_scale = 9.2
aim(scene.camera)
for pos, power, color in [((-3, -4, 6), 950, (1., .95, .85)), ((4, 4, 4), 1350, (.6, .89, 1.))]:
    bpy.ops.object.light_add(type='AREA', location=pos)
    light = bpy.context.object
    light.data.energy, light.data.size, light.data.color = power, 5, color
    aim(light)

for i in range(count):
    bpy.ops.mesh.primitive_cube_add(size=2)
    plate = bpy.context.object
    plate.name = f"Layer {i+1}"
    plate.scale = (1.32, 1.32, .115)
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    bevel = plate.modifiers.new("Soft edges", 'BEVEL')
    bevel.width, bevel.segments = .085, 5
    plate.data.materials.append(brass if i == count//2 else glass)
    for fraction, gap in [(0., .29), (.52, min(.77, 3.0/(count-1))), (1., .29)]:
        frame = 1+fraction*frames
        plate.location.z = (i-(count-1)*.5)*gap
        plate.rotation_euler.z = math.tau*turns*fraction + (.15*i if fraction==.52 else 0.)
        plate.keyframe_insert(data_path='location', frame=frame)
        plate.keyframe_insert(data_path='rotation_euler', frame=frame)
scene.frame_set(1)
bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath('layers.blend'))
bpy.ops.render.render(animation=True)
